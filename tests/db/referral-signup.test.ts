/**
 * T-028: a referral code carried through registration creates a pending referral server-side,
 * with the referee email taken from the new account. Self-referral, unknown codes and a code
 * sent in the body for another email never block registration.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useHarness, type ApiClient } from "./harness";

const h = useHarness();
const uniq = () => randomBytes(4).toString("hex");
const STRONG = "Harness9Strong!";

async function register(email: string, extra: Record<string, unknown> = {}) {
  return h.anon.post("/api/auth/register", { name: "Referee", email, password: STRONG, ...extra });
}

async function makeReferrer() {
  const email = `referrer-${uniq()}@example.test`;
  expect((await register(email)).status).toBe(200);
  const [u] = await h.sql(`SELECT id FROM users WHERE email = $1`, [email]);
  const code = `REF-T028-${uniq().toUpperCase()}`;
  await h.sql(
    `INSERT INTO referral_codes (user_id, code, is_active, referrer_reward_type, referrer_reward_value,
        referee_reward_type, referee_reward_value)
     VALUES ($1, $2, true, 'credit', 50, 'discount', 20)`,
    [u.id, code]
  );
  return { id: u.id as string, email, code };
}

const referralsFor = (email: string) =>
  h.sql(`SELECT * FROM referrals WHERE lower(referee_email) = lower($1)`, [email]);

describe("T-028 referral capture at registration", () => {
  it("a valid code records an unverified referral with the account's email, not yet counted", async () => {
    const ref = await makeReferrer();
    const email = `Referee-${uniq()}@Example.Test`;
    const res = await register(email, { referralCode: ref.code });
    expect(res.status).toBe(200);
    const rows = await referralsFor(email);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("unverified");
    expect(rows[0].referee_email).toBe(email.toLowerCase());
    expect(rows[0].referrer_id).toBe(ref.id);
    expect(Number(rows[0].referee_reward_amount)).toBe(20);
    const [code] = await h.sql(`SELECT total_referrals FROM referral_codes WHERE code = $1`, [
      ref.code,
    ]);
    expect(Number(code.total_referrals)).toBe(0);
  });

  it("an unknown code creates no referral and registration still succeeds", async () => {
    const email = `nobody-${uniq()}@example.test`;
    const res = await register(email, { referralCode: "REF-DOES-NOT-EXIST" });
    expect(res.status).toBe(200);
    expect(await referralsFor(email)).toHaveLength(0);
    const users = await h.sql(`SELECT id FROM users WHERE email = $1`, [email]);
    expect(users).toHaveLength(1);
  });

  it("an inactive code creates no referral", async () => {
    const ref = await makeReferrer();
    await h.sql(`UPDATE referral_codes SET is_active = false WHERE code = $1`, [ref.code]);
    const email = `inactive-${uniq()}@example.test`;
    expect((await register(email, { referralCode: ref.code })).status).toBe(200);
    expect(await referralsFor(email)).toHaveLength(0);
  });

  it("self-referral creates no referral", async () => {
    // Import after useHarness() has set the per-file DATABASE_URL (static import hits 127.0.0.1:1).
    const { recordSignupReferral } = await import("../../server/services/referral-signup");
    const ref = await makeReferrer();
    // (a) the referrer's own id/email with their own code.
    expect(await recordSignupReferral(ref.code, { id: ref.id, email: ref.email })).toBeNull();
    // (b) a different user id carrying the referrer's email in different case.
    expect(
      await recordSignupReferral(ref.code, { id: randomUUID(), email: ref.email.toUpperCase() })
    ).toBeNull();
    expect(await referralsFor(ref.email)).toHaveLength(0);
    const [code] = await h.sql(`SELECT total_referrals FROM referral_codes WHERE code = $1`, [
      ref.code,
    ]);
    expect(Number(code.total_referrals)).toBe(0);
  });

  it("an existing account cannot be attached to a referral by re-registering", async () => {
    const ref = await makeReferrer();
    const email = `existing-${uniq()}@example.test`;
    expect((await register(email)).status).toBe(200);
    expect((await register(email, { referralCode: ref.code })).status).toBe(200);
    expect(await referralsFor(email)).toHaveLength(0);
  });

  it("the referee email cannot be supplied by the request", async () => {
    const ref = await makeReferrer();
    const email = `real-${uniq()}@example.test`;
    const res = await register(email, {
      referralCode: ref.code,
      refereeEmail: "someone-else@example.test",
    });
    expect(res.status).toBe(400); // strictBody refuses unknown fields
    expect(await referralsFor("someone-else@example.test")).toHaveLength(0);
  });
});

// T-029: the caller is always the referee; idempotent per account; nothing counts or pays
// until the referee's email is verified.
describe("T-029 referral hardening", () => {
  const codeCount = async (code: string) =>
    Number(
      (await h.sql(`SELECT total_referrals FROM referral_codes WHERE code = $1`, [code]))[0]
        .total_referrals
    );
  const notesFor = (userId: string) =>
    h.sql(`SELECT 1 FROM notifications WHERE user_id = $1 AND type = 'referral'`, [userId]);
  const track = (as: ApiClient, code: string, extra: Record<string, unknown> = {}) =>
    as.post(`/api/referral/track-signup`, { code, ...extra });

  async function referrerWithCode() {
    const referrer = await h.createTenant();
    const code = (await referrer.as.get(`/api/referral/my-code`)).body.code as string;
    return { referrer, code };
  }

  it("my-code issues a long random code", async () => {
    const { code } = await referrerWithCode();
    expect(code).toMatch(/^REF-[2-9A-Z]{4}-[2-9A-Z]{4}-[2-9A-Z]{4}$/);
  });

  it("track-signup takes no email: another user's email is refused, and the caller cannot use their own code", async () => {
    const { referrer, code } = await referrerWithCode();
    const victim = await h.createTenant();
    const res = await track(referrer.as, code, { refereeEmail: victim.email });
    expect(res.status).toBe(400); // strictBody: unknown field
    expect(await referralsFor(victim.email)).toHaveLength(0);
    const self = await track(referrer.as, code);
    expect(self.status).toBe(400);
    expect(self.body.code).toBe("SELF_REFERRAL");
  });

  it("an unverified caller is stored unverified: not counted, no notification, no reward", async () => {
    const { referrer, code } = await referrerWithCode();
    const referee = await h.createTenant();
    const res = await track(referee.as, code);
    expect(res.status, res.text).toBe(200);
    expect(res.body).toEqual({ recorded: true });
    expect((await referralsFor(referee.email))[0].status).toBe("unverified");
    expect(await codeCount(code)).toBe(0);
    expect(await notesFor(referrer.user.id)).toHaveLength(0);

    const { recordReferralConversion } = await import("../../server/services/stripe.service");
    expect(await recordReferralConversion(referee.company.id)).toBeNull();
    expect(await h.sql(`SELECT 1 FROM billing_credits`)).toHaveLength(0);

    // Eligibility derives from users.email_verified: no hook has run, yet the reward is paid.
    await h.sql(`UPDATE users SET email_verified = true WHERE id = $1`, [referee.user.id]);
    const converted = await recordReferralConversion(referee.company.id);
    expect(converted?.credits).toBeGreaterThan(0);
  });

  it("a repeat call is uniform and creates no second row, counter bump or notification", async () => {
    const { referrer, code } = await referrerWithCode();
    const referee = await h.createTenant({ emailVerified: true });
    const first = await track(referee.as, code);
    const second = await track(referee.as, code);
    expect(first.body).toEqual({ recorded: true });
    expect(second.body).toEqual({ recorded: true });
    expect(await referralsFor(referee.email)).toHaveLength(1);
    expect((await referralsFor(referee.email))[0].status).toBe("pending");
    expect(await codeCount(code)).toBe(1);
    expect(await notesFor(referrer.user.id)).toHaveLength(1);
  });

  it("concurrent identical calls create one row", async () => {
    const { code } = await referrerWithCode();
    const referee = await h.createTenant({ emailVerified: true });
    await Promise.all([1, 2, 3].map(() => track(referee.as, code)));
    expect(await referralsFor(referee.email)).toHaveLength(1);
    expect(await codeCount(code)).toBe(1);
  });

  it("a ?ref= signup counts only after the real /auth/verify-email, once", async () => {
    const ref = await makeReferrer();
    const email = `verify-${uniq()}@example.test`;
    expect((await register(email, { referralCode: ref.code })).status).toBe(200);
    expect((await referralsFor(email))[0].status).toBe("unverified");
    expect(await codeCount(ref.code)).toBe(0);

    const [u] = await h.sql(`SELECT id FROM users WHERE email = $1`, [email]);
    const { hashVerificationToken } =
      await import("../../server/services/security/email-verification");
    const raw = randomBytes(32).toString("hex");
    await h.sql(`DELETE FROM email_verification_tokens WHERE user_id = $1`, [u.id]);
    await h.sql(
      `INSERT INTO email_verification_tokens (user_id, email, token_hash, expires_at)
       VALUES ($1, $2, $3, now() + interval '1 hour')`,
      [u.id, email, hashVerificationToken(raw)]
    );
    const signedIn = await h.anon.post("/api/auth/login", { email, password: STRONG });
    expect(signedIn.status, signedIn.text).toBe(200);
    const res = await h.client(signedIn.body.token as string).post(`/api/auth/verify-email`, {
      token: raw,
    });
    expect(res.status, res.text).toBe(200);
    expect((await referralsFor(email))[0].status).toBe("pending");
    expect(await codeCount(ref.code)).toBe(1);
    expect(await notesFor(ref.id)).toHaveLength(1);

    const { activateReferralsOnVerification } =
      await import("../../server/services/referral-signup");
    expect(await activateReferralsOnVerification({ id: u.id })).toBe(0); // idempotent
    expect(await codeCount(ref.code)).toBe(1);
  });
});

// T-029 retry 2: a referral only pays out if it predates the company's first paid invoice.
describe("T-029 referral payout bounds", () => {
  const paidInvoice = (companyId: string, stripeId: string, paidAt: string) =>
    h.sql(
      `INSERT INTO billing_documents (company_id, kind, number, stripe_invoice_id, status, paid_at, total_fils)
       VALUES ($1, 'invoice', $2, $3, 'paid', $4::timestamp, 1000)`,
      [companyId, `MUH-T029-${uniq()}`, stripeId, paidAt]
    );
  const track = (as: ApiClient, code: string) => as.post(`/api/referral/track-signup`, { code });
  const creditsFor = (referralId: string) =>
    h.sql(`SELECT 1 FROM billing_credits WHERE referral_id = $1`, [referralId]);
  const referralOf = async (refereeId: string) =>
    (await h.sql(`SELECT id FROM referrals WHERE referee_id = $1`, [refereeId]))[0].id as string;

  async function customerWithCode() {
    const t = await h.createTenant({ emailVerified: true });
    const code = (await t.as.get(`/api/referral/my-code`)).body.code as string;
    return { t, code };
  }

  it("two existing paying customers posting each other's codes earn no credit at renewal", async () => {
    const { recordReferralConversion } = await import("../../server/services/stripe.service");
    const a = await customerWithCode();
    const b = await customerWithCode();
    await paidInvoice(a.t.company.id, `in_a1_${uniq()}`, "2020-01-01 00:00:00");
    await paidInvoice(b.t.company.id, `in_b1_${uniq()}`, "2020-01-01 00:00:00");
    expect((await track(a.t.as, b.code)).status).toBe(200);
    expect((await track(b.t.as, a.code)).status).toBe(200);
    const inA = `in_a2_${uniq()}`;
    const inB = `in_b2_${uniq()}`;
    await paidInvoice(a.t.company.id, inA, "2021-01-01 00:00:00");
    await paidInvoice(b.t.company.id, inB, "2021-01-01 00:00:00");
    expect(await recordReferralConversion(a.t.company.id, { stripeInvoiceId: inA })).toBeNull();
    expect(await recordReferralConversion(b.t.company.id, { stripeInvoiceId: inB })).toBeNull();
    for (const t of [a.t, b.t]) {
      const [r] = await h.sql(`SELECT id, status FROM referrals WHERE referee_id = $1`, [
        t.user.id,
      ]);
      expect(r.status).not.toBe("rewarded");
      expect(await creditsFor(r.id)).toHaveLength(0);
    }
  });

  it("a genuine signup whose first paid invoice follows the referral is rewarded once only", async () => {
    const { recordReferralConversion } = await import("../../server/services/stripe.service");
    const ref = await customerWithCode();
    const referee = await h.createTenant({ emailVerified: true });
    expect((await track(referee.as, ref.code)).status).toBe(200);
    const first = `in_first_${uniq()}`;
    await paidInvoice(referee.company.id, first, "2099-01-01 00:00:00");
    const res = await recordReferralConversion(referee.company.id, { stripeInvoiceId: first });
    expect(res?.credits).toBeGreaterThan(0);
    const rid = await referralOf(referee.user.id);
    const n = (await creditsFor(rid)).length;
    const second = `in_second_${uniq()}`;
    await paidInvoice(referee.company.id, second, "2099-02-01 00:00:00");
    expect(
      await recordReferralConversion(referee.company.id, { stripeInvoiceId: second })
    ).toBeNull();
    expect(await creditsFor(rid)).toHaveLength(n);
  });

  it("a legacy email-only row loses to a referee_id row, and unverified -> rewarded bumps total_referrals", async () => {
    const { recordReferralConversion } = await import("../../server/services/stripe.service");
    const legacy = await customerWithCode();
    const real = await customerWithCode();
    const referee = await h.createTenant({ emailVerified: true });
    const [legacyCode] = await h.sql(`SELECT id FROM referral_codes WHERE code = $1`, [
      legacy.code,
    ]);
    const [realCode] = await h.sql(`SELECT id FROM referral_codes WHERE code = $1`, [real.code]);
    // Older email-only row (referee_id NULL), then the caller-bound row.
    await h.sql(
      `INSERT INTO referrals (referral_code_id, referrer_id, referee_email, status, created_at)
       VALUES ($1, $2, $3, 'pending', now() - interval '1 day')`,
      [legacyCode.id, legacy.t.user.id, referee.email.toLowerCase()]
    );
    await h.sql(
      `INSERT INTO referrals (referral_code_id, referrer_id, referee_id, referee_email, status)
       VALUES ($1, $2, $3, $4, 'unverified')`,
      [realCode.id, real.t.user.id, referee.user.id, referee.email.toLowerCase()]
    );
    const inv = `in_pick_${uniq()}`;
    await paidInvoice(referee.company.id, inv, "2099-01-01 00:00:00");
    const res = await recordReferralConversion(referee.company.id, { stripeInvoiceId: inv });
    expect(res).not.toBeNull();
    const rewarded = await h.sql(
      `SELECT referrer_id FROM referrals WHERE status = 'rewarded' AND lower(referee_email) = $1`,
      [referee.email.toLowerCase()]
    );
    expect(rewarded.map((r) => r.referrer_id)).toEqual([real.t.user.id]);
    const [c] = await h.sql(
      `SELECT total_referrals, successful_referrals FROM referral_codes WHERE id = $1`,
      [realCode.id]
    );
    expect(Number(c.total_referrals)).toBe(1);
    expect(Number(c.successful_referrals)).toBe(1);
  });

  it("an OAuth login that proves the mailbox activates a waiting referral", async () => {
    const ref = await customerWithCode();
    const referee = await h.createTenant({ emailVerified: false });
    expect((await track(referee.as, ref.code)).status).toBe(200);
    const own = (status: string) =>
      h.sql(`SELECT 1 FROM referrals WHERE status = $1 AND referee_id = $2`, [
        status,
        referee.user.id,
      ]);
    expect(await own("unverified")).toHaveLength(1);
    const { markOAuthLogin } = await import("../../server/services/oauth.service");
    const profile = {
      provider: "google",
      issuer: "https://accounts.google.com",
      name: "Referee",
      subject: `sub-${uniq()}`,
      email: referee.email,
      emailVerified: true,
      claims: {},
    };
    // Shape follows OAuthIdentityProfile; a type mismatch here is a test bug, not a product one.
    await markOAuthLogin(referee.user.id, profile as never);
    expect(await own("pending")).toHaveLength(1);
  });

  it("a zero-total paid invoice (trial start) pays no referral credit", async () => {
    const { recordPaidSubscriptionInvoice } = await import("../../server/services/stripe.service");
    const ref = await customerWithCode();
    const referee = await h.createTenant({ emailVerified: true });
    expect((await track(referee.as, ref.code)).status).toBe(200);
    const customer = `cus_${uniq()}`;
    const upd = await h.sql(
      `UPDATE subscriptions SET stripe_customer_id = $2 WHERE company_id = $1 RETURNING id`,
      [referee.company.id, customer]
    );
    if (upd.length === 0) {
      await h.sql(
        `INSERT INTO subscriptions (company_id, plan_id, plan_name, current_period_start,
            current_period_end, stripe_customer_id)
         VALUES ($1, 'starter', 'Starter', now(), now() + interval '30 days', $2)`,
        [referee.company.id, customer]
      );
    }
    const rid = await referralOf(referee.user.id);
    await recordPaidSubscriptionInvoice({
      id: `in_zero_${uniq()}`,
      customer,
      total: 0,
      taxFils: 0,
      currency: "aed",
    });
    expect(await creditsFor(rid)).toHaveLength(0);
    expect((await h.sql(`SELECT status FROM referrals WHERE id = $1`, [rid]))[0].status).not.toBe(
      "rewarded"
    );
  });
});
