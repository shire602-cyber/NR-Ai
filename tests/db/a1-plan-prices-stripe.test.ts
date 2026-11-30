/**
 * A1: plan prices and Stripe. With a (mocked) Stripe key configured: a price id is verified
 * against the entered amount, currency and interval and a mismatch is refused; checkout bills the
 * current price's Stripe id (and refuses a plan and cycle with none); the webhook map accepts the
 * current AND the historical price ids so existing subscribers keep working after a change.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type Stripe from "stripe";
import { useHarness } from "./harness";

const h = useHarness();
const stripe = vi.hoisted(() => ({
  createSession: vi.fn(),
  listSessions: vi.fn(),
  listSubscriptions: vi.fn(),
  retrieveSubscription: vi.fn(),
  updateSubscription: vi.fn(),
  retrievePrice: vi.fn(),
  createCustomer: vi.fn(),
}));

vi.mock("stripe", () => ({
  default: class {
    checkout = { sessions: { create: stripe.createSession, list: stripe.listSessions } };
    subscriptions = {
      list: stripe.listSubscriptions,
      retrieve: stripe.retrieveSubscription,
      update: stripe.updateSubscription,
    };
    prices = { retrieve: stripe.retrievePrice };
    customers = { create: stripe.createCustomer };
  },
}));

vi.mock("../../server/config/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../server/config/env")>();
  return { ...actual, getEnv: () => ({ ...actual.getEnv(), STRIPE_SECRET_KEY: "fixture" }) };
});

/** What Stripe returns for a price: AED, recurring, the given amount in fils. */
const stripePrice = (over: Record<string, unknown> = {}) => ({
  id: "price_x",
  unit_amount: 6000,
  currency: "aed",
  active: true,
  recurring: { interval: "month", interval_count: 1 },
  ...over,
});

beforeEach(() => {
  vi.resetAllMocks();
  stripe.listSessions.mockReturnValue([]);
  stripe.listSubscriptions.mockReturnValue([]);
  stripe.createSession.mockResolvedValue({ url: "https://checkout.example.test" });
  stripe.createCustomer.mockResolvedValue({ id: "cus_fixture" });
});

const body = (over: Record<string, unknown> = {}) => ({
  planId: "starter",
  billingCycle: "monthly",
  amountAed: 60,
  stripePriceId: "price_starter_m_v2",
  reason: "Price review",
  ...over,
});

describe("A1 pricing with Stripe configured", () => {
  it("verifies the price id and refuses a mismatch (amount, currency, interval, missing)", async () => {
    const admin = await h.createTenant({ name: "A1StripeVerify", isAdmin: true });
    const post = (over: Record<string, unknown> = {}) =>
      admin.as.post("/api/admin/pricing", body(over));

    stripe.retrievePrice.mockResolvedValue(stripePrice({ unit_amount: 5900 }));
    const amount = await post();
    expect(amount.status).toBe(422);
    expect(amount.body.code).toBe("PLAN_PRICE_STRIPE_MISMATCH");

    stripe.retrievePrice.mockResolvedValue(stripePrice({ currency: "usd" }));
    expect((await post()).body.code).toBe("PLAN_PRICE_STRIPE_MISMATCH");

    stripe.retrievePrice.mockResolvedValue(stripePrice({ recurring: { interval: "year" } }));
    expect((await post()).body.code).toBe("PLAN_PRICE_STRIPE_MISMATCH");

    stripe.retrievePrice.mockResolvedValue(stripePrice({ recurring: null }));
    expect((await post()).body.code).toBe("PLAN_PRICE_STRIPE_MISMATCH");

    stripe.retrievePrice.mockRejectedValue(new Error("No such price"));
    expect((await post()).body.code).toBe("PLAN_PRICE_STRIPE_NOT_FOUND");

    // Nothing was stored for any refused change.
    expect(await h.sql(`SELECT 1 FROM plan_prices`)).toHaveLength(0);

    stripe.retrievePrice.mockResolvedValue(stripePrice());
    const ok = await post();
    expect(ok.status, ok.text).toBe(201);
    expect(ok.body.stripeVerification).toBe("verified");
    expect(stripe.retrievePrice).toHaveBeenLastCalledWith("price_starter_m_v2");
    const [row] = await h.sql<{ stripe_verified: boolean }>(
      `SELECT stripe_verified FROM plan_prices`
    );
    expect(row.stripe_verified).toBe(true);
  });

  it("checkout bills the current Stripe price id and refuses a plan and cycle with none", async () => {
    const admin = await h.createTenant({ name: "A1StripeCheckoutAdmin", isAdmin: true });
    const t = await h.createTenant({ name: "A1StripeCheckout" });
    const checkout = (planId: string, billingCycle: string) =>
      t.as.post(`/api/companies/${t.company.id}/billing/checkout`, { planId, billingCycle });

    // Enterprise yearly has no row and no environment price id: refused, nothing sent to Stripe.
    const refused = await checkout("enterprise", "yearly");
    expect(refused.status, refused.text).toBe(422);
    expect(refused.body.code).toBe("PLAN_PRICE_NO_STRIPE_ID");
    expect(stripe.createSession).not.toHaveBeenCalled();

    stripe.retrievePrice.mockResolvedValue(
      stripePrice({ id: "price_ent_y", unit_amount: 210_000, recurring: { interval: "year" } })
    );
    const set = await admin.as.post(
      "/api/admin/pricing",
      body({
        planId: "enterprise",
        billingCycle: "yearly",
        amountAed: 2100,
        stripePriceId: "price_ent_y",
      })
    );
    expect(set.status, set.text).toBe(201);

    const first = await checkout("enterprise", "yearly");
    expect(first.status, first.text).toBe(200);
    let params = stripe.createSession.mock.calls[0][0] as Stripe.Checkout.SessionCreateParams;
    expect(params.line_items?.[0].price).toBe("price_ent_y");
    expect(params.metadata).toMatchObject({ planId: "enterprise", billingCycle: "yearly" });

    // A later change moves checkout to the new id at once (after the open session is released).
    await h.sql(`UPDATE companies SET stripe_first_checkout_expires_at = NULL WHERE id = $1`, [
      t.company.id,
    ]);
    stripe.retrievePrice.mockResolvedValue(
      stripePrice({ id: "price_ent_y2", unit_amount: 220_000, recurring: { interval: "year" } })
    );
    const set2 = await admin.as.post(
      "/api/admin/pricing",
      body({
        planId: "enterprise",
        billingCycle: "yearly",
        amountAed: 2200,
        stripePriceId: "price_ent_y2",
      })
    );
    expect(set2.status, set2.text).toBe(201);
    const second = await checkout("enterprise", "yearly");
    expect(second.status, second.text).toBe(200);
    params = stripe.createSession.mock.calls[1][0] as Stripe.Checkout.SessionCreateParams;
    expect(params.line_items?.[0].price).toBe("price_ent_y2");
  });

  it("webhook and reconcile map an OLD Stripe price id after a change, and the new one too", async () => {
    const admin = await h.createTenant({ name: "A1StripeWebhookAdmin", isAdmin: true });
    const t = await h.createTenant({ name: "A1StripeWebhook" });
    const { handleWebhookEvent, PLAN_PRICE_MAP } =
      await import("../../server/services/stripe.service");
    const { planForStripePrice } = await import("../../server/services/billing/plan-prices");

    // The environment default is the subscriber's original price.
    const original = PLAN_PRICE_MAP.professional.monthly;
    PLAN_PRICE_MAP.professional.monthly = "price_pro_m_v1";
    try {
      stripe.retrievePrice.mockResolvedValue(stripePrice({ unit_amount: 10_000 }));
      const first = await admin.as.post(
        "/api/admin/pricing",
        body({ planId: "professional", amountAed: 100, stripePriceId: "price_pro_m_v2" })
      );
      expect(first.status, first.text).toBe(201);
      stripe.retrievePrice.mockResolvedValue(stripePrice({ unit_amount: 11_000 }));
      const second = await admin.as.post(
        "/api/admin/pricing",
        body({ planId: "professional", amountAed: 110, stripePriceId: "price_pro_m_v3" })
      );
      expect(second.status, second.text).toBe(201);

      expect(await planForStripePrice("price_pro_m_v1")).toEqual({
        planId: "professional",
        billingCycle: "monthly",
      });
      expect(await planForStripePrice("price_pro_m_v2")).toEqual({
        planId: "professional",
        billingCycle: "monthly",
      });
      expect(await planForStripePrice("price_pro_m_v3")).toEqual({
        planId: "professional",
        billingCycle: "monthly",
      });
      expect(await planForStripePrice("price_unknown")).toBeUndefined();

      // A subscriber still on the first price id: the webhook keeps their plan and cycle.
      const customer = "cus_old_price";
      const subscriptionId = "sub_old_price";
      await h.sql(
        `UPDATE subscriptions SET plan_id = 'professional', billing_cycle = 'monthly', status = 'active',
                stripe_customer_id = $2, stripe_subscription_id = $3, stripe_checkout_completed = true
          WHERE company_id = $1`,
        [t.company.id, customer, subscriptionId]
      );
      const now = Math.floor(Date.now() / 1000);
      const active = {
        id: subscriptionId,
        customer,
        metadata: { companyId: t.company.id, planId: "professional", billingCycle: "monthly" },
        created: now,
        status: "active",
        cancel_at_period_end: false,
        current_period_start: now,
        current_period_end: now + 30 * 86_400,
        items: { data: [{ quantity: 1, price: { id: "price_pro_m_v1" } }] },
      };
      stripe.retrieveSubscription.mockResolvedValue(active);
      await handleWebhookEvent({
        id: "evt_old_price_updated",
        type: "customer.subscription.updated",
        data: { object: active },
      } as unknown as Stripe.Event);
      const page = await t.as.get(`/api/companies/${t.company.id}/billing/subscription`);
      expect(page.body).toMatchObject({
        subscription: { planId: "professional", billingCycle: "monthly" },
        entitlement: { state: "active", planId: "professional" },
      });
    } finally {
      PLAN_PRICE_MAP.professional.monthly = original;
    }
  });
});
