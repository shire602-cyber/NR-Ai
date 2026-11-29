/**
 * T-028: a referral code carried through registration creates a pending referral server-side,
 * with the referee email taken from the new account. Self-referral, unknown codes and a code
 * sent in the body for another email never block registration.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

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

// T-029: idempotent track-signup, and nothing counts until the referee's email is verified.
describe("T-029 referral hardening", () => {
  const codeCount = async (code: string) =>
    Number(
      (await h.sql(`SELECT total_referrals FROM referral_codes WHERE code = $1`, [code]))[0]
        .total_referrals
    );

  it("my-code issues a long random code", async () => {
    const t = await h.createTenant();
    const res = await t.as.get(`/api/referral/my-code`);
    expect(res.status).toBe(200);
    expect(res.body.code).toMatch(/^REF-[2-9A-Z]{4}-[2-9A-Z]{4}-[2-9A-Z]{4}$/);
  });

  it("an unverified referee is stored pending-verification and not counted or notified", async () => {
    const referrer = await h.createTenant();
    const code = (await referrer.as.get(`/api/referral/my-code`)).body.code as string;
    const email = `unverified-${uniq()}@example.test`;
    const res = await referrer.as.post(`/api/referral/track-signup`, { code, refereeEmail: email });
    expect(res.status, res.text).toBe(200);
    expect(res.body.status).toBe("unverified");
    expect(await codeCount(code)).toBe(0);
    const notes = await h.sql(
      `SELECT 1 FROM notifications WHERE user_id = $1 AND type = 'referral'`,
      [referrer.user.id]
    );
    expect(notes).toHaveLength(0);
  });

  it("a repeat track-signup for the same code and email creates no second row and bumps nothing", async () => {
    const referrer = await h.createTenant();
    const referee = await h.createTenant({ emailVerified: true });
    const code = (await referrer.as.get(`/api/referral/my-code`)).body.code as string;
    const body = { code, refereeEmail: referee.email };
    const first = await referrer.as.post(`/api/referral/track-signup`, body);
    const second = await referrer.as.post(`/api/referral/track-signup`, {
      ...body,
      refereeEmail: referee.email.toUpperCase(),
    });
    expect(first.status, first.text).toBe(200);
    expect(second.status, second.text).toBe(200);
    expect(second.body.id).toBe(first.body.id);
    expect(first.body.status).toBe("pending");
    expect(await referralsFor(referee.email)).toHaveLength(1);
    expect(await codeCount(code)).toBe(1);
    const notes = await h.sql(
      `SELECT 1 FROM notifications WHERE user_id = $1 AND type = 'referral'`,
      [referrer.user.id]
    );
    expect(notes).toHaveLength(1);
  });

  it("concurrent identical track-signup calls create one row", async () => {
    const referrer = await h.createTenant();
    const code = (await referrer.as.get(`/api/referral/my-code`)).body.code as string;
    const email = `race-${uniq()}@example.test`;
    await Promise.all(
      [1, 2, 3].map(() =>
        referrer.as.post(`/api/referral/track-signup`, { code, refereeEmail: email })
      )
    );
    expect(await referralsFor(email)).toHaveLength(1);
  });

  it("a signup through ?ref= counts only after the email is verified, once", async () => {
    const ref = await makeReferrer();
    const { activateReferralsOnVerification } =
      await import("../../server/services/referral-signup");
    const email = `verify-${uniq()}@example.test`;
    expect((await register(email, { referralCode: ref.code })).status).toBe(200);
    const [rows] = [await referralsFor(email)];
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("unverified");
    expect(await codeCount(ref.code)).toBe(0);

    const [u] = await h.sql(`SELECT id, email FROM users WHERE email = $1`, [email]);
    expect(await activateReferralsOnVerification({ id: u.id, email: u.email })).toBe(1);
    expect((await referralsFor(email))[0].status).toBe("pending");
    expect(await codeCount(ref.code)).toBe(1);
    const notes = await h.sql(
      `SELECT 1 FROM notifications WHERE user_id = $1 AND type = 'referral'`,
      [ref.id]
    );
    expect(notes).toHaveLength(1);

    // A second verification event changes nothing.
    expect(await activateReferralsOnVerification({ id: u.id, email: u.email })).toBe(0);
    expect(await codeCount(ref.code)).toBe(1);
  });

  it("an unverified track-signup is activated when the referee verifies", async () => {
    const referrer = await h.createTenant();
    const code = (await referrer.as.get(`/api/referral/my-code`)).body.code as string;
    const referee = await h.createTenant();
    const res = await referrer.as.post(`/api/referral/track-signup`, {
      code,
      refereeEmail: referee.email,
    });
    expect(res.body.status).toBe("unverified");
    const { activateReferralsOnVerification } =
      await import("../../server/services/referral-signup");
    await activateReferralsOnVerification({ id: referee.user.id, email: referee.email });
    expect((await referralsFor(referee.email))[0].status).toBe("pending");
    expect(await codeCount(code)).toBe(1);
  });
});
