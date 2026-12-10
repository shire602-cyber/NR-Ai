import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  listSessions: vi.fn(),
  createSession: vi.fn(),
  expireSession: vi.fn(),
  listSubscriptions: vi.fn(),
  getCompany: vi.fn(),
  getSubscription: vi.fn(),
  updateSubscription: vi.fn(),
  pq: vi.fn(),
}));

vi.mock("stripe", () => ({
  default: class {
    checkout = {
      sessions: { create: m.createSession, list: m.listSessions, expire: m.expireSession },
    };
    coupons = { create: vi.fn() };
    subscriptions = { retrieve: vi.fn(), list: m.listSubscriptions, update: vi.fn() };
  },
}));
vi.mock("../../server/config/env", () => ({ getEnv: () => ({ STRIPE_SECRET_KEY: "fixture" }) }));
vi.mock("../../server/storage", () => ({
  storage: {
    listPlanPrices: async () => [],
    getCompany: m.getCompany,
    getSubscription: m.getSubscription,
    updateSubscription: m.updateSubscription,
  },
}));
vi.mock("../../server/services/billing/einvoice-allowance", () => ({
  anchorEInvoiceSubscription: vi.fn(),
  clearEInvoiceLastPlan: vi.fn(),
}));
vi.mock("../../server/services/connectors/pq", () => ({ pq: m.pq }));

import { createCheckoutSession, PLAN_PRICE_MAP } from "../../server/services/stripe.service";

const open = (over: Record<string, unknown> = {}) => ({
  id: "cs_open",
  mode: "subscription",
  status: "open",
  url: "https://checkout.example.test/open",
  customer: "cus",
  metadata: { companyId: "company", planId: "starter", billingCycle: "monthly" },
  line_items: { data: [{ price: { id: "price_fixture" }, quantity: 1 }] },
  ...over,
});
const request = (plan = "starter") =>
  createCheckoutSession("company", plan, "monthly", "https://ex.test/ok", "https://ex.test/no");

describe("backing out of checkout (T-1070)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.getCompany.mockResolvedValue({ id: "company", stripeFirstCheckoutExpiresAt: null });
    m.getSubscription.mockResolvedValue({
      id: "sub-row",
      planId: "free",
      stripeSubscriptionId: null,
      stripeCustomerId: "cus",
      stripeCheckoutCompleted: false,
    });
    m.listSubscriptions.mockReturnValue([]);
    m.createSession.mockResolvedValue({ url: "https://checkout.example.test/new" });
    m.expireSession.mockResolvedValue({});
    m.pq.mockResolvedValue({ rowCount: 1, rows: [] });
    PLAN_PRICE_MAP.starter.monthly = "price_fixture";
    PLAN_PRICE_MAP.professional.monthly = "price_pro";
  });

  it("returns the still-open session for the same plan and price", async () => {
    m.listSessions.mockReturnValue([open()]);
    await expect(request()).resolves.toBe("https://checkout.example.test/open");
    expect(m.createSession).not.toHaveBeenCalled();
    expect(m.expireSession).not.toHaveBeenCalled();
  });

  it("expires an open session for another plan before creating the new one", async () => {
    m.listSessions.mockReturnValue([open()]);
    await expect(request("professional")).resolves.toBe("https://checkout.example.test/new");
    expect(m.expireSession).toHaveBeenCalledExactlyOnceWith("cs_open");
    expect(m.expireSession.mock.invocationCallOrder[0]).toBeLessThan(
      m.createSession.mock.invocationCallOrder[0]
    );
  });

  it("expires an open session whose price no longer matches", async () => {
    m.listSessions.mockReturnValue([
      open({ line_items: { data: [{ price: { id: "price_old" }, quantity: 1 }] } }),
    ]);
    await request();
    expect(m.expireSession).toHaveBeenCalledWith("cs_open");
  });

  it("creates nothing when the open session cannot be expired", async () => {
    m.listSessions.mockReturnValue([open()]);
    m.expireSession.mockRejectedValue(new Error("already completed"));
    await expect(request("professional")).rejects.toMatchObject({
      code: "STRIPE_CHECKOUT_IN_PROGRESS",
    });
    expect(m.createSession).not.toHaveBeenCalled();
  });
});
