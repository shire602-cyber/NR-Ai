process.env.DB_POOL_MAX = process.env.DB_POOL_MAX || "8";

/**
 * T-740: the MFA pending token is single-use, and the token_blacklist insert (token_hash is the
 * primary key) is the gate. Two verifications racing with the same pending token must not both
 * mint a session, even when each presents a different valid second factor.
 */
import { describe, expect, it } from "vitest";
import { generateSync } from "otplib";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function enrolWithRecoveryCodes(t: Tenant): Promise<string[]> {
  const start = await t.as.post("/api/auth/mfa/enroll", {});
  expect(start.status, start.text).toBe(200);
  const confirm = await t.as.post("/api/auth/mfa/enroll/confirm", {
    code: generateSync({ secret: start.body.secret }),
  });
  expect(confirm.status, confirm.text).toBe(200);
  return confirm.body.recoveryCodes as string[];
}

async function pendingToken(t: Tenant): Promise<string> {
  const pw = await h.anon.post("/api/auth/login", { email: t.email, password: t.password });
  expect(pw.status, pw.text).toBe(200);
  expect(pw.body.mfaRequired).toBe(true);
  return pw.body.mfaToken as string;
}

describe("T-740 MFA pending token single-use gate", () => {
  it("sequential replay of the pending token with a second valid recovery code is refused", async () => {
    const t = await h.createTenant({ name: "T740a" });
    const codes = await enrolWithRecoveryCodes(t);
    const mfaToken = await pendingToken(t);

    const first = await h.anon.post("/api/auth/mfa/verify-login", { mfaToken, code: codes[0] });
    expect(first.status, first.text).toBe(200);
    expect(first.body.token).toBeTruthy();

    const replay = await h.anon.post("/api/auth/mfa/verify-login", { mfaToken, code: codes[1] });
    expect(replay.status, replay.text).toBe(401);
    expect(replay.body.code).toBe("MFA_TOKEN_INVALID");
    expect(replay.body.token).toBeUndefined();

    // T-787: a sequential replay is refused at the blacklist pre-check, before verifySecondFactor,
    // so codes[1] is NOT consumed and nothing extra is audited: only the winner's use (codes[0]).
    // (The concurrent race below is where a loser burns a code; the route audits that case.)
    const used = await h.sql(
      `SELECT id FROM audit_logs WHERE user_id = $1 AND action = 'mfa.recovery_code_used'`,
      [t.user.id]
    );
    expect(used).toHaveLength(1);

    // The refused replay did not burn codes[1]: it still works with a fresh pending token.
    const again = await h.anon.post("/api/auth/mfa/verify-login", {
      mfaToken: await pendingToken(t),
      code: codes[1],
    });
    expect(again.status, again.text).toBe(200);
  });

  it("concurrent verifications with the same pending token and different recovery codes: one session", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const t = await h.createTenant({ name: "T740b" });
    const codes = await enrolWithRecoveryCodes(t);

    // A single race rarely interleaves; repeat with a fresh pending token each round.
    let round = 0;
    for (; round < 4; round++) {
      const mfaToken = await pendingToken(t);
      const a = codes[round * 2];
      const b = codes[round * 2 + 1];
      const results = await Promise.all(
        [a, b].map((code) => h.anon.post("/api/auth/mfa/verify-login", { mfaToken, code }))
      );
      const summary = results.map((r) => `${r.status} ${r.text}`).join(" | ");
      expect(
        results.filter((r) => r.status === 200),
        summary
      ).toHaveLength(1);
      const loser = results.find((r) => r.status !== 200)!;
      expect(loser.status, summary).toBe(401);
      expect(loser.body.code, summary).toBe("MFA_TOKEN_INVALID");
      expect(loser.body.token, summary).toBeUndefined();
    }
  });
});
