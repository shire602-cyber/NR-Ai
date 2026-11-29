/**
 * T-028: a referral code carried through registration creates a pending referral server-side,
 * with the referee email taken from the new account. Self-referral, unknown codes and a code
 * sent in the body for another email never block registration.
 */
import { randomBytes } from "node:crypto";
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
  it("a valid code records a pending referral with the account's email", async () => {
    const ref = await makeReferrer();
    const email = `Referee-${uniq()}@Example.Test`;
    const res = await register(email, { referralCode: ref.code });
    expect(res.status).toBe(200);
    const rows = await referralsFor(email);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("pending");
    expect(rows[0].referee_email).toBe(email);
    expect(rows[0].referrer_id).toBe(ref.id);
    expect(Number(rows[0].referee_reward_amount)).toBe(20);
    const [code] = await h.sql(`SELECT total_referrals FROM referral_codes WHERE code = $1`, [
      ref.code,
    ]);
    expect(Number(code.total_referrals)).toBe(1);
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
    const email = `selfref-${uniq()}@example.test`;
    expect((await register(email)).status).toBe(200);
    const [u] = await h.sql(`SELECT id FROM users WHERE email = $1`, [email]);
    const code = `REF-SELF-${uniq().toUpperCase()}`;
    await h.sql(
      `INSERT INTO referral_codes (user_id, code, is_active, referrer_reward_type, referrer_reward_value,
          referee_reward_type, referee_reward_value) VALUES ($1, $2, true, 'credit', 50, 'discount', 20)`,
      [u.id, code]
    );
    // Same person registering again with their own code: the existing account is refused
    // generically and nothing is recorded.
    expect((await register(email, { referralCode: code })).status).toBe(200);
    expect(await referralsFor(email)).toHaveLength(0);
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
