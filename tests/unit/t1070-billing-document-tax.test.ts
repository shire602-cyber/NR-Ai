import { beforeEach, describe, expect, it, vi } from "vitest";
import type Stripe from "stripe";

const m = vi.hoisted(() => ({ pq: vi.fn() }));
vi.mock("../../server/config/env", () => ({ getEnv: () => ({ STRIPE_SECRET_KEY: "fixture" }) }));
vi.mock("../../server/storage", () => ({
  storage: {
    listPlanPrices: async () => [],
    claimStripeEvent: vi.fn().mockResolvedValue({ outcome: "claimed", lease: "l" }),
    completeStripeEvent: vi.fn().mockResolvedValue(true),
    releaseStripeEvent: vi.fn(),
  },
}));
vi.mock("../../server/services/connectors/pq", () => ({ pq: m.pq }));
vi.mock("../../server/services/growth/growth-events", () => ({
  recordGrowthEventSafe: vi.fn(),
  recordPaymentRefundedSafe: vi.fn(),
}));

import { handleWebhookEvent } from "../../server/services/stripe.service";

function inserts() {
  return m.pq.mock.calls.filter(([q]) => /INSERT INTO billing_documents/.test(q as string));
}

async function paid(invoice: Record<string, unknown>) {
  await handleWebhookEvent({
    id: `evt_${Math.random()}`,
    type: "invoice.paid",
    created: 1,
    data: {
      object: { id: "in_1", customer: "cus", currency: "aed", amount_paid: 1, ...invoice },
    },
  } as unknown as Stripe.Event);
}

describe("billing documents use Stripe's own tax (T-1070)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.pq.mockImplementation(async (q: string) => {
      if (/FROM subscriptions/.test(q))
        return { rows: [{ company_id: "c", plan_id: "starter", billing_cycle: "monthly" }] };
      if (/INSERT INTO billing_documents/.test(q)) return { rows: [{ number: "N-1" }] };
      return { rows: [{ n: 1 }] };
    });
  });

  it("records the tax Stripe added on a VAT-exclusive price", async () => {
    // 100.00 AED price + 5.00 tax = 105.00 charged.
    await paid({ total: 10500, total_tax_amounts: [{ amount: 500 }] });
    const params = inserts()[0][1] as unknown[];
    expect(params.slice(9, 13)).toEqual([10000, 500, 0, 10500]);
  });

  it("records no VAT when Stripe charged no tax", async () => {
    await paid({ total: 10000, total_tax_amounts: [] });
    const params = inserts()[0][1] as unknown[];
    expect(params.slice(9, 13)).toEqual([10000, 0, 0, 10000]);
  });

  it("keeps a discounted total exact: net plus tax equals what was charged", async () => {
    // 100.00 less 10.00 discount, 5% tax on 90.00 = 4.50, total 94.50.
    await paid({
      total: 9450,
      total_tax_amounts: [{ amount: 450 }],
      total_discount_amounts: [{ amount: 1000 }],
    });
    const params = inserts()[0][1] as unknown[];
    expect(params.slice(9, 13)).toEqual([9000, 450, 1000, 9450]);
  });
});
