import { beforeEach, describe, expect, it, vi } from "vitest";
import { defaultPriceBook } from "../../shared/plan-price-defaults";
import { setPriceBook } from "../../shared/plan-prices";
import { REFERRAL_OFFER, einvoiceYearlyPrice } from "../../shared/plans";
import { toFils } from "../../shared/money";

const m = vi.hoisted(() => ({
  warn: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  pq: vi.fn(),
  createBalanceTransaction: vi.fn(),
  claimReferralReward: vi.fn(),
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
  createLogger: () => ({ warn: m.warn, error: m.error, info: m.info, debug: vi.fn() }),
}));
vi.mock("../../server/storage", () => ({
  storage: { claimReferralReward: m.claimReferralReward },
}));
vi.mock("../../server/services/connectors/pq", () => ({ pq: m.pq }));
// The price book is set by each test; never reload it from the database.
vi.mock("../../server/services/billing/plan-prices", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/billing/plan-prices")>()),
  ensurePriceBook: vi.fn(async () => undefined),
}));

import {
  recordPaidSubscriptionInvoice,
  recordReferralConversion,
} from "../../server/services/stripe.service";

const referral = {
  id: "referral-1",
  status: "pending",
  referral_code_id: "code-1",
  referrer_id: "referrer-1",
};

describe("T-591 / T-718 referrer credit is applied to Stripe at most once", () => {
  let planId: string;
  let existingRow: { status: string; stripe_ref: string | null };
  let updates: unknown[][];
  let pendingRows: unknown[];

  beforeEach(() => {
    vi.clearAllMocks();
    setPriceBook(defaultPriceBook());
    planId = "starter";
    updates = [];
    pendingRows = [referral];
    existingRow = { status: "ledgered", stripe_ref: null };
    m.createBalanceTransaction.mockResolvedValue({ id: "txn-1" });
    m.claimReferralReward.mockResolvedValue({ outcome: "claimed", credits: 1 });
    m.pq.mockImplementation(async (query: string, params: unknown[]) => {
      if (/FROM referrals r/.test(query)) return { rowCount: pendingRows.length, rows: pendingRows };
      if (/role = 'owner' LIMIT 1/.test(query)) return { rowCount: 1, rows: [{ user_id: "u" }] };
      if (/AS plan_id/.test(query)) return { rowCount: 1, rows: [{ plan_id: planId }] };
      if (/JOIN subscriptions s/.test(query)) {
        return { rowCount: 1, rows: [{ company_id: "co-ref", stripe_customer_id: "cus-1" }] };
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
      // One month of the Starter monthly price from the book (55 AED), in fils.
      expect.objectContaining({ amount: -toFils(defaultPriceBook().starter.monthly), currency: "aed" }),
      { idempotencyKey: "referral-reward:referral-1:referrer" }
    );
    expect(updates).toEqual([["referral-1", "txn-1"]]);
  });

  it("claims with the offer's cap and windows, never AED literals", async () => {
    await recordReferralConversion("company", { stripeInvoiceId: "in-1" });
    expect(m.claimReferralReward).toHaveBeenCalledWith(
      expect.objectContaining({
        referralId: "referral-1",
        referrerId: "referrer-1",
        referrerCreditFils: 5500,
        maxRewarded: REFERRAL_OFFER.maxRewardedPerWindow,
        windowDays: REFERRAL_OFFER.rewardWindowDays,
      })
    );
    expect(REFERRAL_OFFER).toMatchObject({
      maxRewardedPerWindow: 12,
      rewardWindowDays: 365,
      refereeWindowDays: 90,
    });
  });

  it("the credit follows the price book: change the book and the credit changes", async () => {
    const book = defaultPriceBook();
    book.professional.monthly = 120;
    setPriceBook(book);
    planId = "professional";
    await recordReferralConversion("company", { stripeInvoiceId: "in-1" });
    expect(m.claimReferralReward).toHaveBeenCalledWith(
      expect.objectContaining({ referrerCreditFils: 12000 })
    );
    expect(m.createBalanceTransaction).toHaveBeenCalledWith(
      "cus-1",
      expect.objectContaining({ amount: -12000 }),
      expect.anything()
    );
  });

  it("an e-invoicing referee earns a twelfth of the yearly price", async () => {
    const book = defaultPriceBook();
    book.einvoiceYearly = 1200;
    setPriceBook(book);
    expect(einvoiceYearlyPrice()).toBe(1200);
    planId = "einvoice";
    await recordReferralConversion("company", { stripeInvoiceId: "in-1" });
    expect(m.claimReferralReward).toHaveBeenCalledWith(
      expect.objectContaining({ referrerCreditFils: 10000 })
    );
  });

  it("a plan with no price-book month earns nothing and claims nothing", async () => {
    planId = "practice";
    const out = await recordReferralConversion("company", { stripeInvoiceId: "in-1" });
    expect(out).toBeNull();
    expect(m.claimReferralReward).not.toHaveBeenCalled();
    expect(m.createBalanceTransaction).not.toHaveBeenCalled();
  });

  it("writes a referee credit only when a discount was applied to the invoice", async () => {
    await recordReferralConversion("company", { stripeInvoiceId: "in-1", discountFils: 0 });
    expect(m.claimReferralReward.mock.calls[0][0].referee).toBeNull();
    await recordReferralConversion("company", { stripeInvoiceId: "in-2" });
    expect(m.claimReferralReward.mock.calls[1][0].referee).toBeNull();
    await recordReferralConversion("company", { stripeInvoiceId: "in-3", discountFils: 5500 });
    expect(m.claimReferralReward.mock.calls[2][0].referee).toEqual({
      amountFils: 5500,
      status: "applied_stripe",
      stripeRef: "in-3",
    });
  });

  it("does not call Stripe again when the claim was already made", async () => {
    await recordReferralConversion("company", { stripeInvoiceId: "in-1" });
    m.claimReferralReward.mockResolvedValue({ outcome: "already", credits: 0 });
    await recordReferralConversion("company", { stripeInvoiceId: "in-1" });
    expect(m.createBalanceTransaction).toHaveBeenCalledTimes(1);
  });

  it("a referrer at the rolling cap is not credited in Stripe", async () => {
    m.claimReferralReward.mockResolvedValue({ outcome: "capped", credits: 0 });
    const out = await recordReferralConversion("company", { stripeInvoiceId: "in-1" });
    expect(out).toEqual({ referralId: "referral-1", credits: 0 });
    expect(m.createBalanceTransaction).not.toHaveBeenCalled();
    expect(m.warn).not.toHaveBeenCalled();
  });

  it("a referral outside the 90-day window or already rewarded is never claimed", async () => {
    pendingRows = [];
    const out = await recordReferralConversion("company", { stripeInvoiceId: "in-1" });
    expect(out).toBeNull();
    expect(m.claimReferralReward).not.toHaveBeenCalled();
    // The window is bound in the pending query, from the offer constant.
    const params = m.pq.mock.calls.find(([q]) => /FROM referrals r/.test(q as string))![1];
    expect(params).toEqual(["company", "in-1", REFERRAL_OFFER.refereeWindowDays]);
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
    m.claimReferralReward.mockResolvedValue({ outcome: "already", credits: 0 });
    await recordReferralConversion("company", { stripeInvoiceId: "in-1" });
    expect(m.createBalanceTransaction).not.toHaveBeenCalled();
    expect(m.warn).toHaveBeenCalledWith(
      { referralId: "referral-1" },
      expect.stringContaining("needs manual application")
    );
  });

  it("does not warn when the existing claim was applied in Stripe", async () => {
    m.claimReferralReward.mockResolvedValue({ outcome: "already", credits: 0 });
    existingRow = { status: "applied_stripe", stripe_ref: "txn-0" };
    await recordReferralConversion("company", { stripeInvoiceId: "in-1" });
    expect(m.warn).not.toHaveBeenCalled();
  });

  it("a zero-total invoice (trial start) does not trigger the reward", async () => {
    m.pq.mockImplementation(async (query: string) => {
      if (/FROM subscriptions\s+WHERE stripe_customer_id/.test(query)) {
        return {
          rowCount: 1,
          rows: [{ company_id: "co", plan_id: "starter", billing_cycle: "monthly", seat_count: 1 }],
        };
      }
      if (/FROM referrals r/.test(query)) return { rowCount: 1, rows: [referral] };
      if (/AS plan_id/.test(query)) return { rowCount: 1, rows: [{ plan_id: "starter" }] };
      if (/JOIN subscriptions s/.test(query)) {
        return { rowCount: 1, rows: [{ company_id: "co-ref", stripe_customer_id: null }] };
      }
      return { rowCount: 1, rows: [{ n: "1", number: "MUH-1", user_id: "u" }] };
    });
    await recordPaidSubscriptionInvoice({
      id: "in-zero",
      customer: "cus-x",
      total: 0,
      currency: "aed",
    });
    expect(m.pq.mock.calls.some(([q]) => /FROM referrals r/.test(q as string))).toBe(false);
    expect(m.claimReferralReward).not.toHaveBeenCalled();
    await recordPaidSubscriptionInvoice({
      id: "in-paid",
      customer: "cus-x",
      total: 5775,
      discountFils: 0,
      currency: "aed",
    });
    expect(m.claimReferralReward).toHaveBeenCalledTimes(1);
  });
});
