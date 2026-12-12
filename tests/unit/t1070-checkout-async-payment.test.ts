import { beforeEach, describe, expect, it, vi } from "vitest";
import type Stripe from "stripe";

const m = vi.hoisted(() => ({
  retrieveSubscription: vi.fn(),
  getSubscription: vi.fn(),
  write: vi.fn(),
}));

vi.mock("stripe", () => ({
  default: class {
    checkout = { sessions: { create: vi.fn(), list: vi.fn() } };
    subscriptions = { retrieve: m.retrieveSubscription, list: vi.fn(), update: vi.fn() };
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
    claimStripeEvent: vi.fn().mockResolvedValue({ outcome: "claimed", lease: "l" }),
    completeStripeEvent: vi.fn().mockResolvedValue(true),
    releaseStripeEvent: vi.fn(),
  },
}));
vi.mock("../../server/services/billing/einvoice-allowance", () => ({
  anchorEInvoiceSubscription: vi.fn(),
  clearEInvoiceLastPlan: vi.fn(),
}));
vi.mock("../../server/services/connectors/pq", () => ({ pq: vi.fn() }));

import { handleWebhookEvent } from "../../server/services/stripe.service";

const session = (paymentStatus: string) => ({
  id: "cs_1",
  mode: "subscription",
  payment_status: paymentStatus,
  customer: "cus",
  subscription: "sub_1",
  metadata: { companyId: "company", planId: "starter", billingCycle: "monthly" },
});
const event = (type: string, object: unknown) =>
  ({ id: `evt_${type}_${Math.random()}`, type, data: { object } }) as unknown as Stripe.Event;

describe("delayed checkout payment (T-1070)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.getSubscription.mockResolvedValue({
      companyId: "company",
      stripeCustomerId: "cus",
      stripeSubscriptionId: null,
      stripeCheckoutCompleted: false,
    });
    m.retrieveSubscription.mockResolvedValue({
      id: "sub_1",
      customer: "cus",
      metadata: { companyId: "company", planId: "starter", billingCycle: "monthly" },
      status: "active",
      current_period_start: 1_795_369_600,
      current_period_end: 1_797_961_600,
      items: { data: [{ quantity: 1 }] },
    });
  });

  it("links the subscription when the delayed payment succeeds", async () => {
    await handleWebhookEvent(event("checkout.session.async_payment_succeeded", session("paid")));
    expect(m.write).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ stripeSubscriptionId: "sub_1", status: "active" })
    );
  });

  it("gives no access when the session completes with the payment still pending", async () => {
    await handleWebhookEvent(event("checkout.session.completed", session("unpaid")));
    expect(m.write).not.toHaveBeenCalled();
  });

  it("gives no access when a delayed payment fails", async () => {
    await handleWebhookEvent(event("checkout.session.async_payment_failed", session("unpaid")));
    expect(m.write).not.toHaveBeenCalled();
  });

  it("is safe when the success event repeats or follows a late failure", async () => {
    const linked = {
      companyId: "company",
      stripeCustomerId: "cus",
      stripeSubscriptionId: "sub_1",
    };
    m.getSubscription.mockResolvedValue(linked);
    await handleWebhookEvent(event("checkout.session.async_payment_failed", session("unpaid")));
    await handleWebhookEvent(event("checkout.session.async_payment_succeeded", session("paid")));
    expect(m.write).not.toHaveBeenCalled();
  });
});
