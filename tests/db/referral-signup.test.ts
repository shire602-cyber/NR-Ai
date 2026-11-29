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
    const res = await h.anon.post(`/api/auth/verify-email`, { token: raw });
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
