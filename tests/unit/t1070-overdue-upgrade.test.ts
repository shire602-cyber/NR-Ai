import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  retrieve: vi.fn(),
  update: vi.fn(),
  getSubscription: vi.fn(),
  write: vi.fn(),
}));

vi.mock("stripe", () => ({
  default: class {
    checkout = { sessions: { create: vi.fn(), list: vi.fn() } };
    subscriptions = { retrieve: m.retrieve, list: vi.fn(), update: m.update };
  },
}));
vi.mock("../../server/config/env", () => ({ getEnv: () => ({ STRIPE_SECRET_KEY: "fixture" }) }));
vi.mock("../../server/storage", () => ({
  storage: {
    listPlanPrices: async () => [],
    getSubscription: m.getSubscription,
    reconcileStripeSubscription: async (
      subscription: unknown,
      read: (s: unknown) => Promise<{ data?: unknown; result: unknown }>
    ) => {
      const { data, result } = await read(subscription);
      if (data) await m.write(subscription, data);
      return result;
    },
  },
}));
vi.mock("../../server/services/billing/einvoice-allowance", () => ({
  anchorEInvoiceSubscription: vi.fn(),
  clearEInvoiceLastPlan: vi.fn(),
}));
vi.mock("../../server/services/connectors/pq", () => ({
  pq: vi.fn(async () => ({ rows: [{ n: "5" }] })),
}));

import { changeSubscriptionPlan, PLAN_PRICE_MAP } from "../../server/services/stripe.service";

function setup(opts: {
  local?: string;
  stripe?: string;
  planId?: string;
  cycle?: string;
  seats?: number;
}) {
  const planId = opts.planId ?? "professional";
  const cycle = opts.cycle ?? "monthly";
  m.getSubscription.mockResolvedValue({
    id: "row",
    companyId: "company",
    planId,
    billingCycle: cycle,
    status: opts.local ?? "past_due",
    seatCount: opts.seats ?? 1,
    stripeSubscriptionId: "sub_1",
    stripeCustomerId: "cus",
  });
  m.retrieve.mockResolvedValue({
    id: "sub_1",
    customer: "cus",
    metadata: { companyId: "company" },
    status: opts.stripe ?? "past_due",
    current_period_start: 1_795_369_600,
    current_period_end: 1_797_961_600,
    items: {
      data: [{ id: "item", price: { id: `price-${planId}-${cycle}` }, quantity: opts.seats ?? 1 }],
    },
  });
}

describe("overdue accounts cannot upgrade (T-1070)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    PLAN_PRICE_MAP.starter.monthly = "price-starter-monthly";
    PLAN_PRICE_MAP.professional.monthly = "price-professional-monthly";
    PLAN_PRICE_MAP.professional.yearly = "price-professional-yearly";
    PLAN_PRICE_MAP.enterprise.monthly = "price-enterprise-monthly";
  });

  it.each([
    ["a higher plan", { planId: "enterprise" }],
    ["more seats", { seats: 5 }],
    ["monthly to yearly", { billingCycle: "yearly" as const }],
  ])("refuses %s while past_due", async (_n, change) => {
    setup({});
    await expect(changeSubscriptionPlan("company", change)).rejects.toMatchObject({
      code: "PAYMENT_OVERDUE",
      httpStatus: 402,
    });
    expect(m.update).not.toHaveBeenCalled();
    expect(m.write).not.toHaveBeenCalled();
  });

  it("refuses when only Stripe says unpaid", async () => {
    setup({ local: "active", stripe: "unpaid" });
    await expect(changeSubscriptionPlan("company", { planId: "enterprise" })).rejects.toMatchObject(
      { code: "PAYMENT_OVERDUE" }
    );
  });

  it("refuses a higher plan even when seats go down", async () => {
    setup({ seats: 4 });
    await expect(
      changeSubscriptionPlan("company", { planId: "enterprise", seats: 1 })
    ).rejects.toMatchObject({ code: "PAYMENT_OVERDUE" });
  });

  it("still allows a downgrade and fewer seats while overdue", async () => {
    setup({ seats: 4 });
    await changeSubscriptionPlan("company", { planId: "starter", seats: 2 });
    expect(m.update).toHaveBeenCalledTimes(1);
  });

  it("allows a downgrade that names no seats when the company has since added members", async () => {
    vi.stubEnv("STRIPE_PER_SEAT", "true");
    setup({ planId: "enterprise", seats: 2 });
    await changeSubscriptionPlan("company", { planId: "professional" });
    expect(m.update).toHaveBeenCalledTimes(1);
    vi.unstubAllEnvs();
  });

  it("allows an upgrade for an account in good standing", async () => {
    setup({ local: "active", stripe: "active" });
    await changeSubscriptionPlan("company", { planId: "enterprise" });
    expect(m.update).toHaveBeenCalledTimes(1);
  });
});
