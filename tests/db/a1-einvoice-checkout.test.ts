/**
 * A1: a paid checkout of the yearly E-invoicing package is applied (plan "einvoice", Stripe
 * subscription linked, document-year anchor set at the real subscription start), a renewal keeps
 * it, and a cancellation returns the company to the read-only no-plan state.
 */
import { beforeEach, expect, it, vi } from "vitest";
import type Stripe from "stripe";
import { useHarness } from "./harness";

const h = useHarness();
const stripe = vi.hoisted(() => ({
  listSessions: vi.fn(),
  listSubscriptions: vi.fn(),
  retrieveSubscription: vi.fn(),
}));

vi.mock("stripe", () => ({
  default: class {
    checkout = { sessions: { create: vi.fn(), list: stripe.listSessions } };
    subscriptions = {
      list: stripe.listSubscriptions,
      retrieve: stripe.retrieveSubscription,
      update: vi.fn(),
    };
  },
}));

vi.mock("../../server/config/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../server/config/env")>();
  return { ...actual, getEnv: () => ({ ...actual.getEnv(), STRIPE_SECRET_KEY: "fixture" }) };
});

beforeEach(() => {
  vi.resetAllMocks();
  stripe.listSessions.mockReturnValue([]);
  stripe.listSubscriptions.mockReturnValue([]);
});

it("applies the E-invoicing checkout, keeps it on renewal, and falls back on cancel", async () => {
  const t = await h.createTenant();
  const companyId = t.company.id;
  await h.sql(`UPDATE subscriptions SET stripe_customer_id = 'ei-customer' WHERE company_id = $1`, [
    companyId,
  ]);
  const { PLAN_PRICE_MAP, handleWebhookEvent } =
    await import("../../server/services/stripe.service");
  const old = PLAN_PRICE_MAP.einvoice.yearly;
  PLAN_PRICE_MAP.einvoice.yearly = "price-einvoice-yearly";
  const start = Math.floor(Date.now() / 1000) - 86_400;
  const sub = (periodStart: number) => ({
    id: "ei-subscription",
    customer: "ei-customer",
    metadata: { companyId, planId: "einvoice", billingCycle: "yearly" },
    status: "active",
    current_period_start: periodStart,
    current_period_end: periodStart + 365 * 86_400,
    items: { data: [{ id: "item", price: { id: "price-einvoice-yearly" }, quantity: 1 }] },
  });
  const event = (type: string, object: unknown) =>
    ({ id: `evt-${type}-${Math.random()}`, type, data: { object } }) as unknown as Stripe.Event;
  try {
    stripe.retrieveSubscription.mockResolvedValue(sub(start));
    await handleWebhookEvent(
      event("checkout.session.completed", {
        id: "ei-session",
        mode: "subscription",
        status: "complete",
        customer: "ei-customer",
        subscription: "ei-subscription",
        metadata: { companyId, planId: "einvoice", billingCycle: "yearly" },
      })
    );
    const [row] = await h.sql<{
      plan_id: string;
      stripe_subscription_id: string;
      billing_cycle: string;
    }>(
      `SELECT plan_id, stripe_subscription_id, billing_cycle FROM subscriptions WHERE company_id = $1`,
      [companyId]
    );
    expect(row).toMatchObject({
      plan_id: "einvoice",
      stripe_subscription_id: "ei-subscription",
      billing_cycle: "yearly",
    });
    const anchors = await h.sql<{ metric: string }>(
      `SELECT metric FROM usage_counters WHERE company_id = $1 AND period = 'einv-anchor'`,
      [companyId]
    );
    expect(anchors).toHaveLength(1);
    expect(anchors[0].metric).toBe(new Date(start * 1000).toISOString().slice(0, 10));
    const ent = await t.as.get(`/api/companies/${companyId}/billing/subscription`);
    expect(ent.body.entitlement).toMatchObject({ state: "active", planId: "einvoice" });

    // Renewal: a new period, same package, same anchor.
    const renewed = start + 365 * 86_400;
    stripe.retrieveSubscription.mockResolvedValue(sub(renewed));
    await handleWebhookEvent(event("customer.subscription.updated", sub(renewed)));
    const [after] = await h.sql<{ plan_id: string; start: Date }>(
      `SELECT plan_id, current_period_start AS start FROM subscriptions WHERE company_id = $1`,
      [companyId]
    );
    expect(after.plan_id).toBe("einvoice");
    expect(Math.floor(new Date(after.start).getTime() / 1000)).toBe(renewed);
    const anchors2 = await h.sql<{ metric: string }>(
      `SELECT metric FROM usage_counters WHERE company_id = $1 AND period = 'einv-anchor'`,
      [companyId]
    );
    expect(anchors2).toEqual(anchors);

    // Cancel: back to the no-plan marker, Stripe link removed.
    await handleWebhookEvent(
      event("customer.subscription.deleted", { ...sub(renewed), status: "canceled" })
    );
    const [gone] = await h.sql<{ plan_id: string; stripe_subscription_id: string | null }>(
      `SELECT plan_id, stripe_subscription_id FROM subscriptions WHERE company_id = $1`,
      [companyId]
    );
    expect(gone).toMatchObject({ plan_id: "free", stripe_subscription_id: null });
  } finally {
    PLAN_PRICE_MAP.einvoice.yearly = old;
  }
});
