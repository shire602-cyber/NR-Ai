import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  pq: vi.fn(),
  createBalanceTransaction: vi.fn(),
}));

vi.mock("stripe", () => ({
  default: class {
    customers = { createBalanceTransaction: m.createBalanceTransaction };
  },
}));
// Fixture value only; assembled from parts so no key-shaped literal appears in source.
vi.mock("../../server/config/env", () => ({
  getEnv: () => ({ STRIPE_SECRET_KEY: ["fixture", "stripe", "value"].join("_") }),
}));
vi.mock("../../server/storage", () => ({ storage: {} }));
vi.mock("../../server/services/connectors/pq", () => ({ pq: m.pq }));

import { recordReferralConversion } from "../../server/services/stripe.service";

const referral = {
  id: "referral-1",
  status: "pending",
  referral_code_id: "code-1",
  referrer_id: "referrer-1",
  referee_reward_amount: 0,
  referrer_reward_amount: 50,
  referee_reward_type: "discount",
};

describe("T-591 referrer credit is applied to Stripe at most once", () => {
  let claimed: boolean;
  let updates: unknown[][];

  beforeEach(() => {
    vi.clearAllMocks();
    claimed = false;
    updates = [];
    m.createBalanceTransaction.mockResolvedValue({ id: "txn-1" });
    m.pq.mockImplementation(async (query: string, params: unknown[]) => {
      if (/FROM referrals r/.test(query)) return { rowCount: 1, rows: [referral] };
      if (/role = 'owner' LIMIT 1/.test(query)) return { rowCount: 1, rows: [{ user_id: "u" }] };
      if (/JOIN subscriptions s/.test(query)) {
        return { rowCount: 1, rows: [{ company_id: "co-ref", stripe_customer_id: "cus-1" }] };
      }
      if (/^\s*INSERT INTO billing_credits/.test(query)) {
        // ON CONFLICT DO NOTHING: only the first insert for the referral claims the row.
        if (claimed) return { rowCount: 0, rows: [] };
        claimed = true;
        return { rowCount: 1, rows: [] };
      }
      if (/UPDATE billing_credits/.test(query)) updates.push(params);
      return { rowCount: 1, rows: [] };
    });
  });

  it("passes a per-referral idempotency key to Stripe and marks the claim applied", async () => {
    await recordReferralConversion("company", { stripeInvoiceId: "in-1" });
    expect(m.createBalanceTransaction).toHaveBeenCalledTimes(1);
    expect(m.createBalanceTransaction).toHaveBeenCalledWith(
      "cus-1",
      expect.objectContaining({ amount: -5000, currency: "aed" }),
      { idempotencyKey: "referral-credit:referral-1:referrer" }
    );
    expect(updates).toEqual([["referral-1", "txn-1"]]);
  });

  it("does not call Stripe again when the credit row is already claimed", async () => {
    await recordReferralConversion("company", { stripeInvoiceId: "in-1" });
    await recordReferralConversion("company", { stripeInvoiceId: "in-1" });
    expect(m.createBalanceTransaction).toHaveBeenCalledTimes(1);
  });

  it("leaves the claim ledgered when Stripe fails", async () => {
    m.createBalanceTransaction.mockRejectedValueOnce(new Error("down"));
    await recordReferralConversion("company", { stripeInvoiceId: "in-1" });
    expect(updates).toEqual([]);
  });
});
