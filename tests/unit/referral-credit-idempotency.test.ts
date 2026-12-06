import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  warn: vi.fn(),
  error: vi.fn(),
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
vi.mock("../../server/config/logger", () => ({
  createLogger: () => ({ warn: m.warn, error: m.error, info: vi.fn(), debug: vi.fn() }),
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
  let existingRow: { status: string; stripe_ref: string | null };

  beforeEach(() => {
    vi.clearAllMocks();
    claimed = false;
    updates = [];
    existingRow = { status: "ledgered", stripe_ref: null };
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
      if (/SELECT status, stripe_ref FROM billing_credits/.test(query)) {
        return { rowCount: 1, rows: [existingRow] };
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

  it("logs an error with the transaction id when Stripe succeeds but the row update fails", async () => {
    const base = m.pq.getMockImplementation()!;
    m.pq.mockImplementation(async (query: string, params: unknown[]) => {
      if (/UPDATE billing_credits/.test(query)) throw new Error("db down");
      return base(query, params);
    });
    await recordReferralConversion("company", { stripeInvoiceId: "in-1" });
    expect(m.error).toHaveBeenCalledWith(
      expect.objectContaining({ stripeTransactionId: "txn-1", referralId: "referral-1" }),
      "Referral credit applied in Stripe, row not marked"
    );
    expect(m.warn).not.toHaveBeenCalled();
  });

  it("warns for a stuck ledgered claim and does not retry Stripe", async () => {
    claimed = true;
    await recordReferralConversion("company", { stripeInvoiceId: "in-1" });
    expect(m.createBalanceTransaction).not.toHaveBeenCalled();
    expect(m.warn).toHaveBeenCalledWith(
      { referralId: "referral-1" },
      expect.stringContaining("needs manual application")
    );
  });

  it("does not warn when the existing claim was applied in Stripe", async () => {
    claimed = true;
    existingRow = { status: "applied_stripe", stripe_ref: "txn-0" };
    await recordReferralConversion("company", { stripeInvoiceId: "in-1" });
    expect(m.warn).not.toHaveBeenCalled();
  });
});
