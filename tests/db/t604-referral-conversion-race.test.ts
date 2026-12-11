/**
 * T-604: two concurrent deliveries of the same conversion count the referral once. The referrer
 * and referee credits are single rows, and the referral_codes counters move exactly once.
 */
import { expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { useHarness } from "./harness";

const h = useHarness();

it("T-604: parallel recordReferralConversion bumps the counters once and creates one credit per side", async () => {
  const { recordReferralConversion } = await import("../../server/services/stripe.service");
  const referrer = await h.createTenant({ emailVerified: true });
  const code = (await referrer.as.get(`/api/referral/my-code`)).body.code as string;
  const referee = await h.createTenant({ emailVerified: true });
  const tracked = await referee.as.post(`/api/referral/track-signup`, { code });
  expect(tracked.status, tracked.text).toBe(200);
  const [ref] = await h.sql(`SELECT id FROM referrals WHERE referee_id = $1`, [referee.user.id]);

  const inv = `in_t604_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  await h.sql(
    `INSERT INTO billing_documents (company_id, kind, number, stripe_invoice_id, plan_id, status, paid_at, total_fils)
     VALUES ($1, 'invoice', $2, $3, 'starter', 'paid', '2099-01-01 00:00:00'::timestamp, 1000)`,
    [referee.company.id, `MUH-T604-${inv}`, inv]
  );

  await Promise.all([
    recordReferralConversion(referee.company.id, { stripeInvoiceId: inv }),
    recordReferralConversion(referee.company.id, { stripeInvoiceId: inv }),
  ]);

  const [code1] = await h.sql(
    `SELECT successful_referrals, total_rewards_earned FROM referral_codes WHERE code = $1`,
    [code]
  );
  expect(Number(code1.successful_referrals)).toBe(1);
  const credits = await h.sql(`SELECT beneficiary FROM billing_credits WHERE referral_id = $1`, [
    ref.id,
  ]);
  // Exactly one referrer credit, and at most one referee credit (when a referee reward is
  // configured). The single Stripe balance call per claim is covered by
  // tests/unit/referral-credit-idempotency.test.ts.
  const sides = credits.map((c) => c.beneficiary as string);
  expect(sides.filter((x) => x === "referrer")).toHaveLength(1);
  expect(sides.filter((x) => x === "referee").length).toBeLessThanOrEqual(1);
  const rewardPerReferral = Number(code1.total_rewards_earned);

  // A later replay of the same delivery changes nothing.
  await recordReferralConversion(referee.company.id, { stripeInvoiceId: inv });
  const [code2] = await h.sql(
    `SELECT successful_referrals, total_rewards_earned FROM referral_codes WHERE code = $1`,
    [code]
  );
  expect(Number(code2.successful_referrals)).toBe(1);
  expect(Number(code2.total_rewards_earned)).toBe(rewardPerReferral);
});
