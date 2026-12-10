/**
 * T-046: referral follow-ups.
 *  1. the referral row and the referrer's counter are written in ONE transaction;
 *  2. a referrer gets at most REFERRAL_NOTIFICATIONS_PER_UAE_DAY notifications per UAE day, the
 *     referral is still recorded over the cap;
 *  3. the referral code rides the OAuth state and is recorded on an OAuth sign-up, validated the
 *     same way as on the password path.
 * The OAuth provider is not exercised: the callback route runs with a stubbed state and profile
 * (same approach as onboarding-signup-locale.test.ts).
 */
import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { withOAuthState } from "./oauth-state-cookie";
import { useHarness } from "./harness";

const oauth = vi.hoisted(() => ({
  nextPath: "/dashboard",
  profile: null as null | object,
  failLink: false,
}));

vi.mock("../../server/services/oauth.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../server/services/oauth.service")>();
  return {
    ...actual,
    consumeOAuthState: vi.fn(async (provider: string) => ({
      state: "s",
      provider,
      codeVerifier: "v",
      nonce: "n",
      nextPath: oauth.nextPath,
    })),
    linkAuthIdentity: vi.fn(async (...args: Parameters<typeof actual.linkAuthIdentity>) => {
      if (oauth.failLink) throw new Error("forced link failure");
      return actual.linkAuthIdentity(...args);
    }),
    exchangeOAuthCallback: vi.fn(async () => {
      if (!oauth.profile) throw new Error("no mocked profile queued");
      return oauth.profile;
    }),
  };
});

const h = useHarness();
const uniq = () => randomBytes(4).toString("hex");

async function makeReferrer() {
  const t = await h.createTenant({ emailVerified: true });
  const code = `REF-T046-${uniq().toUpperCase()}`;
  const [row] = await h.sql(
    `INSERT INTO referral_codes (user_id, code, is_active, referrer_reward_type, referrer_reward_value,
        referee_reward_type, referee_reward_value)
     VALUES ($1, $2, true, 'credit', 50, 'discount', 20) RETURNING id`,
    [t.user.id, code]
  );
  return { userId: t.user.id as string, codeId: row.id as string, code };
}

const total = async (code: string) =>
  Number(
    (await h.sql(`SELECT total_referrals FROM referral_codes WHERE code = $1`, [code]))[0]
      .total_referrals
  );
const referralsBy = (referrerId: string) =>
  h.sql(`SELECT 1 FROM referrals WHERE referrer_id = $1`, [referrerId]);
const notesFor = (userId: string) =>
  h.sql(`SELECT 1 FROM notifications WHERE user_id = $1 AND type = 'referral'`, [userId]);

describe("T-046 referral row and counter are one transaction", () => {
  const failCounter = async (name: string, code: string) => {
    await h.sql(
      `CREATE OR REPLACE FUNCTION ${name}() RETURNS trigger AS $$
       BEGIN
         IF NEW.code = '${code}' AND NEW.total_referrals <> OLD.total_referrals THEN
           RAISE EXCEPTION 'forced failure after the referral insert';
         END IF;
         RETURN NEW;
       END $$ LANGUAGE plpgsql`
    );
    await h.sql(
      `CREATE TRIGGER ${name} BEFORE UPDATE ON referral_codes FOR EACH ROW EXECUTE FUNCTION ${name}()`
    );
  };
  const clear = async (name: string) => {
    await h.sql(`DROP TRIGGER IF EXISTS ${name} ON referral_codes`);
    await h.sql(`DROP FUNCTION IF EXISTS ${name}()`);
  };

  it("a failure after the insert leaves neither the referral nor the count", async () => {
    const ref = await makeReferrer();
    const referee = await h.createTenant({ emailVerified: true });
    const { storage } = await import("../../server/storage");
    const input = {
      referralCodeId: ref.codeId,
      referrerId: ref.userId,
      refereeId: referee.user.id,
      signupSource: "link",
      referrerRewardAmount: 50,
      refereeRewardAmount: 20,
    };
    await failCounter("t046_fail_bump", ref.code);
    try {
      await expect(storage.recordReferralSignup(input)).rejects.toThrow();
    } finally {
      await clear("t046_fail_bump");
    }
    expect(await referralsBy(ref.userId)).toHaveLength(0);
    expect(await total(ref.code)).toBe(0);

    // With the fault removed the same call writes both.
    const ok = await storage.recordReferralSignup(input);
    expect(ok?.created).toBe(true);
    expect(await referralsBy(ref.userId)).toHaveLength(1);
    expect(await total(ref.code)).toBe(1);
  });

  it("verification activation is atomic too: a failed count keeps the referral unverified", async () => {
    const ref = await makeReferrer();
    const referee = await h.createTenant({ emailVerified: false });
    const { storage } = await import("../../server/storage");
    const made = await storage.recordReferralSignup({
      referralCodeId: ref.codeId,
      referrerId: ref.userId,
      refereeId: referee.user.id,
      signupSource: "link",
      referrerRewardAmount: 50,
      refereeRewardAmount: 20,
    });
    expect(made?.referral.status).toBe("unverified");
    await failCounter("t046_fail_activate", ref.code);
    try {
      await expect(storage.activateVerifiedReferrals({ id: referee.user.id })).rejects.toThrow();
    } finally {
      await clear("t046_fail_activate");
    }
    const [row] = await h.sql(`SELECT status FROM referrals WHERE referee_id = $1`, [
      referee.user.id,
    ]);
    expect(row.status).toBe("unverified");
    expect(await total(ref.code)).toBe(0);
  });
});

describe("T-046 referrer notification cap per UAE day", () => {
  it("the (N+1)th referral gives no notification but is still recorded and counted", async () => {
    const { recordSignupReferral, REFERRAL_NOTIFICATIONS_PER_UAE_DAY } =
      await import("../../server/services/referral-signup");
    const cap = REFERRAL_NOTIFICATIONS_PER_UAE_DAY;
    const ref = await makeReferrer();
    for (let i = 0; i < cap + 1; i += 1) {
      const referee = await h.createTenant({ emailVerified: true });
      const res = await recordSignupReferral(ref.code, {
        id: referee.user.id,
        email: referee.email,
      });
      expect(res?.referralId).toBeTruthy();
      expect(await notesFor(ref.userId)).toHaveLength(Math.min(i + 1, cap));
    }
    expect(await referralsBy(ref.userId)).toHaveLength(cap + 1);
    expect(await total(ref.code)).toBe(cap + 1);
  });

  it("concurrent notifications for one referrer never exceed the cap", async () => {
    // On PGlite (one connection) the calls queue instead of overlapping; on Postgres they race
    // and the advisory lock is what holds the cap.
    const { notifyReferrer, REFERRAL_NOTIFICATIONS_PER_UAE_DAY } =
      await import("../../server/services/referral-signup");
    const cap = REFERRAL_NOTIFICATIONS_PER_UAE_DAY;
    const ref = await makeReferrer();
    await Promise.all(Array.from({ length: cap + 3 }, () => notifyReferrer(ref.userId)));
    expect(await notesFor(ref.userId)).toHaveLength(cap);
  });

  it("yesterday's notifications (UAE day) do not count against today's cap", async () => {
    const { notifyReferrer, REFERRAL_NOTIFICATIONS_PER_UAE_DAY } =
      await import("../../server/services/referral-signup");
    const cap = REFERRAL_NOTIFICATIONS_PER_UAE_DAY;
    const ref = await makeReferrer();
    for (let i = 0; i < cap; i += 1) {
      await h.sql(
        `INSERT INTO notifications (user_id, type, title, message, created_at)
         VALUES ($1, 'referral', 'x', 'y', now() - interval '2 days')`,
        [ref.userId]
      );
    }
    await notifyReferrer(ref.userId);
    expect(await notesFor(ref.userId)).toHaveLength(cap + 1);
    for (let i = 0; i < cap + 2; i += 1) await notifyReferrer(ref.userId);
    expect(await notesFor(ref.userId)).toHaveLength(cap + 1 + (cap - 1));
  });
});

describe("T-046 referral code through the OAuth sign-up", () => {
  async function socialSignup(nextPath: string) {
    const email = `oauth_${uniq()}@harness.test`;
    oauth.nextPath = nextPath;
    oauth.profile = {
      provider: "google",
      issuer: "https://accounts.google.com",
      subject: `sub-${uniq()}`,
      email,
      emailVerified: true,
      name: "Social Person",
      claims: {},
    };
    const res = await h.anon.get(
      "/api/auth/oauth/google/callback?state=s&code=c",
      await withOAuthState("google")
    );
    const [user] = await h.sql(`SELECT id FROM users WHERE email = $1`, [email]);
    return { res, user: user as { id: string } | undefined, email };
  }
  const referralOf = (userId: string) =>
    h.sql(`SELECT status, referrer_id FROM referrals WHERE referee_id = $1`, [userId]);

  it("a valid code on the OAuth state records the referral exactly like the password path", async () => {
    const ref = await makeReferrer();
    const { res, user } = await socialSignup(`/dashboard?signup_ref=${ref.code}`);
    expect(res.status).toBe(302);
    expect(String(res.headers.get("location"))).not.toContain("signup_ref");
    const rows = await referralOf(user!.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "pending", referrer_id: ref.userId });
    expect(await total(ref.code)).toBe(1); // the provider proved the mailbox: counted now
    expect(await notesFor(ref.userId)).toHaveLength(1);
  });

  it("an unknown, inactive or malformed code records nothing and sign-in still works", async () => {
    const ref = await makeReferrer();
    await h.sql(`UPDATE referral_codes SET is_active = false WHERE code = $1`, [ref.code]);
    for (const code of [ref.code, "REF-DOES-NOT-EXIST", "bad%20code!"]) {
      const { res, user } = await socialSignup(`/dashboard?signup_ref=${code}`);
      expect(res.status).toBe(302);
      expect(user).toBeTruthy();
      expect(await referralOf(user!.id)).toHaveLength(0);
    }
  });

  it("a link failure after the customer is created leaves no referral, count or notification; the failure URL hides the code", async () => {
    const ref = await makeReferrer();
    oauth.failLink = true;
    try {
      const { res, user } = await socialSignup(
        `/dashboard?signup_ref=${ref.code}&signup_locale=ar`
      );
      expect(res.status).toBe(302);
      const location = String(res.headers.get("location"));
      expect(location).toContain("oauth_error");
      expect(location).not.toContain("signup_ref");
      expect(location).not.toContain("signup_locale");
      expect(user).toBeTruthy(); // the orphan account exists, but nothing was recorded for it
      expect(await referralOf(user!.id)).toHaveLength(0);
    } finally {
      oauth.failLink = false;
    }
    expect(await total(ref.code)).toBe(0);
    expect(await notesFor(ref.userId)).toHaveLength(0);
  });

  it("the start route embeds only a plausible code in the stored next path", async () => {
    const { withOAuthSignupReferral, extractOAuthSignupReferral } = await vi.importActual<
      typeof import("../../server/services/oauth.service")
    >("../../server/services/oauth.service");
    const carried = withOAuthSignupReferral("/dashboard?signup_plan=pro", "REF-ABCD-1234");
    expect(extractOAuthSignupReferral(carried)).toEqual({
      referralCode: "REF-ABCD-1234",
      nextPath: "/dashboard?signup_plan=pro",
    });
    expect(withOAuthSignupReferral("/dashboard", "no spaces & <b>")).toBe("/dashboard");
    expect(withOAuthSignupReferral("/dashboard", "x".repeat(65))).toBe("/dashboard");
    expect(
      extractOAuthSignupReferral("/dashboard?signup_ref=%3Cb%3E").referralCode
    ).toBeUndefined();
  });
});
