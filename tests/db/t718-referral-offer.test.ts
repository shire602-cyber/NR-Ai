/**
 * T-718: the referral offer is one month each way from the price book. The referrer is credited
 * (billing credit only) at the referee's first non-zero paid invoice, at most 12 rewarded per
 * rolling 365 days, only inside the 90-day referee window; the referee's credit row exists only
 * when a discount was applied. The check and the write are one transaction under a lock.
 */
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { useHarness } from "./harness";

const h = useHarness();

type Tenant = Awaited<ReturnType<typeof h.createTenant>>;

async function makeReferrer() {
  const referrer = await h.createTenant({ emailVerified: true });
  const code = (await referrer.as.get(`/api/referral/my-code`)).body.code as string;
  const [row] = await h.sql(`SELECT id FROM referral_codes WHERE code = $1`, [code]);
  return { referrer, code, codeId: row.id as string };
}

async function makeReferee(code: string) {
  const referee = await h.createTenant({ emailVerified: true });
  const tracked = await referee.as.post(`/api/referral/track-signup`, { code });
  expect(tracked.status, tracked.text).toBe(200);
  const [ref] = await h.sql(`SELECT id FROM referrals WHERE referee_id = $1`, [referee.user.id]);
  return { referee, referralId: ref.id as string };
}

async function paidInvoice(referee: Tenant, planId: string, total = 5775) {
  const inv = `in_t718_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  await h.sql(
    `INSERT INTO billing_documents (company_id, kind, number, stripe_invoice_id, plan_id, status, paid_at, total_fils)
     VALUES ($1, 'invoice', $2, $3, $4, 'paid', '2099-01-01 00:00:00'::timestamp, $5)`,
    [referee.company.id, `MUH-T718-${inv}`, inv, planId, total]
  );
  return inv;
}

async function convert(referee: Tenant, planId: string, opts: { discountFils?: number } = {}) {
  const { recordReferralConversion } = await import("../../server/services/stripe.service");
  const inv = await paidInvoice(referee, planId);
  return recordReferralConversion(referee.company.id, { stripeInvoiceId: inv, ...opts });
}

const credits = (referralId: string) =>
  h.sql(
    `SELECT beneficiary, kind, amount_fils, status FROM billing_credits WHERE referral_id = $1`,
    [referralId]
  );

async function seedRewarded(referrerId: string, codeId: string, n: number, daysAgo: number) {
  for (let i = 0; i < n; i++) {
    await h.sql(
      `INSERT INTO referrals (referral_code_id, referrer_id, status, referrer_reward_status, rewarded_at)
       VALUES ($1, $2, 'rewarded', 'credited', now() - make_interval(days => $3::int))`,
      [codeId, referrerId, daysAgo]
    );
  }
}

describe("T-718 referral offer from the price book", () => {
  it("credits one month of the paid plan to the referrer, once, with no referee row without a discount", async () => {
    const { referrer, code } = await makeReferrer();
    const { referee, referralId } = await makeReferee(code);
    const out = await convert(referee, "starter");
    expect(out?.referralId).toBe(referralId);
    const rows = await credits(referralId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ beneficiary: "referrer", kind: "credit" });
    // Starter monthly default 55 AED; the figure is read from the price book, not coded here.
    expect(Number(rows[0].amount_fils)).toBe(5500);
    const [r] = await h.sql(`SELECT status FROM referrals WHERE id = $1`, [referralId]);
    expect(r.status).toBe("rewarded");

    // A later paid invoice for the same referee changes nothing.
    expect(await convert(referee, "starter")).toBeNull();
    expect(await credits(referralId)).toHaveLength(1);
    expect(referrer.company.id).toBeTruthy();
  });

  it("an e-invoicing referee earns a twelfth of the yearly price", async () => {
    const { code } = await makeReferrer();
    const { referee, referralId } = await makeReferee(code);
    await convert(referee, "einvoice");
    const rows = await credits(referralId);
    // Default yearly 990 AED / 12 = 82.50 AED.
    expect(rows.map((r) => Number(r.amount_fils))).toEqual([8250]);
  });

  it("writes the referee row only when a discount was applied", async () => {
    const { code } = await makeReferrer();
    const { referee, referralId } = await makeReferee(code);
    await convert(referee, "professional", { discountFils: 9500 });
    const rows = await credits(referralId);
    const refereeRow = rows.find((r) => r.beneficiary === "referee");
    expect(Number(refereeRow?.amount_fils)).toBe(9500);
    expect(Number(rows.find((r) => r.beneficiary === "referrer")?.amount_fils)).toBe(9500);
  });

  it("a referee outside the 90-day window is not rewarded", async () => {
    const { code } = await makeReferrer();
    const { referee, referralId } = await makeReferee(code);
    await h.sql(`UPDATE users SET created_at = now() - interval '91 days' WHERE id = $1`, [
      referee.user.id,
    ]);
    expect(await convert(referee, "starter")).toBeNull();
    expect(await credits(referralId)).toHaveLength(0);
    const [r] = await h.sql(`SELECT status FROM referrals WHERE id = $1`, [referralId]);
    expect(r.status).not.toBe("rewarded");
  });

  it("the 13th rewarded referral in a rolling 365 days is not rewarded; older ones do not count", async () => {
    const { referrer, code, codeId } = await makeReferrer();
    // Twelve rewarded a year and a day ago do not count against the cap.
    await seedRewarded(referrer.user.id, codeId, 12, 366);
    const first = await makeReferee(code);
    expect((await convert(first.referee, "starter"))?.referralId).toBe(first.referralId);
    expect(await credits(first.referralId)).toHaveLength(1);

    // Eleven recent ones plus the one just rewarded make twelve: the next is over the cap.
    await seedRewarded(referrer.user.id, codeId, 11, 10);
    const over = await makeReferee(code);
    await convert(over.referee, "starter", { discountFils: 5500 });
    const rows = await credits(over.referralId);
    // The referrer is not credited; the referee's own welcome discount is still recorded.
    expect(rows.map((r) => r.beneficiary)).toEqual(["referee"]);
    const [r] = await h.sql(`SELECT status, referrer_reward_status FROM referrals WHERE id = $1`, [
      over.referralId,
    ]);
    expect(r).toMatchObject({ status: "expired", referrer_reward_status: "capped" });
  });

  it("two concurrent deliveries reward the referral once (check and write share one transaction)", async () => {
    const { code } = await makeReferrer();
    const { referee, referralId } = await makeReferee(code);
    const { recordReferralConversion } = await import("../../server/services/stripe.service");
    const inv = await paidInvoice(referee, "starter");
    await Promise.all([
      recordReferralConversion(referee.company.id, { stripeInvoiceId: inv }),
      recordReferralConversion(referee.company.id, { stripeInvoiceId: inv }),
      recordReferralConversion(referee.company.id, { stripeInvoiceId: inv }),
    ]);
    expect(await credits(referralId)).toHaveLength(1);
  });
});
