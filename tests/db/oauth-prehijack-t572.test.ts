/**
 * T-572: an unverified account pre-registered with someone else's email must lose its password
 * and sessions when the real mailbox owner links an OAuth identity. Verified accounts are
 * untouched.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateSync } from "otplib";
import { withOAuthState } from "./oauth-state-cookie";
import { useHarness } from "./harness";

const profiles: Array<Record<string, unknown>> = [];

vi.mock("../../server/services/oauth.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../server/services/oauth.service")>();
  return {
    ...actual,
    consumeOAuthState: vi.fn(async (provider: string) => ({
      state: "s",
      provider,
      codeVerifier: "v",
      nonce: "n",
      nextPath: "/dashboard",
    })),
    exchangeOAuthCallback: vi.fn(async () => {
      const next = profiles.shift();
      if (!next) throw new Error("no mocked profile queued");
      return next;
    }),
  };
});

const h = useHarness();

afterEach(() => {
  profiles.length = 0;
});

function googleProfile(subject: string, email: string) {
  return {
    provider: "google",
    issuer: "https://accounts.google.com",
    subject,
    email,
    emailVerified: true,
    name: "Real Owner",
    claims: { sub: subject },
  };
}

describe("T-572 OAuth linking cannot be pre-hijacked", () => {
  it("T-572: linking onto an unverified account kills the attacker's password and refresh tokens", async () => {
    const t = await h.createTenant({ name: "Prehijack" });
    const [before] = await h.sql(`SELECT email_verified FROM users WHERE id = $1`, [t.user.id]);
    expect(before.email_verified).toBe(false);
    const live = await h.sql(
      `SELECT 1 FROM refresh_sessions WHERE user_id = $1 AND revoked_at IS NULL`,
      [t.user.id]
    );
    expect(live.length).toBeGreaterThan(0);

    profiles.push(googleProfile("sub-prehijack-1", t.email));
    const r = await h.anon.get(
      "/api/auth/oauth/google/callback?state=s&code=c",
      await withOAuthState("google")
    );
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).not.toMatch(/error|failed/i);

    const attacker = await h.anon.post("/api/auth/login", {
      email: t.email,
      password: t.password,
    });
    expect(attacker.status).toBe(401);

    const [after] = await h.sql(`SELECT email_verified FROM users WHERE id = $1`, [t.user.id]);
    expect(after.email_verified).toBe(true);
    const stillLive = await h.sql(
      `SELECT s.id FROM refresh_sessions s WHERE s.user_id = $1 AND s.revoked_at IS NULL`,
      [t.user.id]
    );
    // Only the session issued by this OAuth sign-in survives.
    expect(stillLive).toHaveLength(1);
    const links = await h.sql(`SELECT user_id FROM auth_identities WHERE provider_subject = $1`, [
      "sub-prehijack-1",
    ]);
    expect(links).toEqual([{ user_id: t.user.id }]);
  });

  it("T-572: linking onto a verified account keeps the password", async () => {
    const t = await h.createTenant({ name: "Verified Link", emailVerified: true });
    profiles.push(googleProfile("sub-prehijack-2", t.email));
    const r = await h.anon.get(
      "/api/auth/oauth/google/callback?state=s&code=c",
      await withOAuthState("google")
    );
    expect(r.status).toBe(302);
    const login = await h.anon.post("/api/auth/login", { email: t.email, password: t.password });
    expect(login.status, login.text).toBe(200);
  });
  it("T-572: API keys are suspended, invitations revoked and both token kinds dead after the link; MFA is removed", async () => {
    const t = await h.createTenant({ name: "Prehijack Full" });
    const login = await h.anon.post("/api/auth/login", { email: t.email, password: t.password });
    expect(login.status).toBe(200);
    const { token, refreshToken } = login.body as { token: string; refreshToken: string };
    expect((await h.client(token).get("/api/auth/me")).status).toBe(200);

    const key = await t.as.post(`/api/companies/${t.company.id}/api-keys`, {
      name: "Planted",
      scopes: ["read:accounts"],
    });
    expect(key.status, key.text).toBe(201);
    const enrol = await t.as.post("/api/auth/mfa/enroll", {});
    expect(enrol.status, enrol.text).toBe(200);
    const confirmed = await t.as.post("/api/auth/mfa/enroll/confirm", {
      code: generateSync({ secret: enrol.body.secret }),
    });
    expect(confirmed.status, confirmed.text).toBe(200);
    await h.sql(
      `INSERT INTO company_invitations (company_id, email, role, token_hash, invited_by, status, expires_at)
       VALUES ($1, 'planted@harness.test', 'employee', $2, $3, 'pending', now() + interval '7 days')`,
      [t.company.id, `hash-${t.user.id}`, t.user.id]
    );

    profiles.push(googleProfile("sub-prehijack-3", t.email));
    const r = await h.anon.get(
      "/api/auth/oauth/google/callback?state=s&code=c",
      await withOAuthState("google")
    );
    expect(r.status).toBe(302);

    expect((await h.client(token).get("/api/auth/me")).status).toBe(401);
    expect((await h.anon.post("/api/auth/refresh", { refreshToken })).status).toBe(401);
    const [u] = await h.sql(
      `SELECT mfa_enabled, mfa_secret_enc, mfa_pending_secret_enc FROM users WHERE id = $1`,
      [t.user.id]
    );
    // A2: the unverified row's enrolled MFA was the squatter's; it is removed so it cannot lock the owner out.
    expect(u.mfa_enabled).toBe(false);
    expect(u.mfa_secret_enc).toBeNull();
    expect(u.mfa_pending_secret_enc).toBeNull();
    expect(
      await h.sql(`SELECT 1 FROM user_mfa_recovery_codes WHERE user_id = $1`, [t.user.id])
    ).toHaveLength(0);
    // Keys are suspended reversibly: inactive, not revoked.
    expect(
      await h.sql(`SELECT is_active, revoked_at FROM api_keys WHERE created_by = $1`, [t.user.id])
    ).toEqual([{ is_active: false, revoked_at: null }]);
    expect(
      await h.sql(`SELECT status FROM company_invitations WHERE invited_by = $1`, [t.user.id])
    ).toEqual([{ status: "revoked" }]);
    // Memberships are kept.
    expect(await h.sql(`SELECT 1 FROM company_users WHERE user_id = $1`, [t.user.id])).toHaveLength(
      1
    );
    expect(
      await h.sql(`SELECT 1 FROM audit_logs WHERE action = $1`, [
        "auth.oauth_link_unverified_reset",
      ])
    ).not.toHaveLength(0);
  });

  it("T-572: a change-password write that lands before the OAuth reset gets only stale tokens", async () => {
    const t = await h.createTenant({ name: "Prehijack Race" });
    const { changePasswordIfHashUnchanged } = await import("../../server/services/oauth-prehijack");
    const { generateToken } = await import("../../server/middleware/auth");
    const [row] = await h.sql(`SELECT password_hash, token_version FROM users WHERE id = $1`, [
      t.user.id,
    ]);
    // 1. The attacker's change-password write lands first (hash, version and sessions together).
    const version = await changePasswordIfHashUnchanged(
      t.user.id,
      row.password_hash,
      "attacker-hash"
    );
    expect(version).toBe(row.token_version + 1);
    // 2. The real owner's OAuth link resets the account.
    profiles.push(googleProfile("sub-prehijack-4", t.email));
    const r = await h.anon.get(
      "/api/auth/oauth/google/callback?state=s&code=c",
      await withOAuthState("google")
    );
    expect(r.status).toBe(302);
    // 3. The change-password request now issues its tokens from the version it was returned.
    const stale = generateToken({
      id: t.user.id,
      email: t.email,
      tokenVersion: version,
    } as never);
    expect((await h.client(stale).get("/api/auth/me")).status).toBe(401);
    // Control: the same kind of token at the current version is accepted.
    const [now] = await h.sql(`SELECT token_version FROM users WHERE id = $1`, [t.user.id]);
    expect(now.token_version).toBeGreaterThan(version!);
    const current = generateToken({
      id: t.user.id,
      email: t.email,
      tokenVersion: now.token_version,
    } as never);
    expect((await h.client(current).get("/api/auth/me")).status).toBe(200);
    // A second write with the old hash matches nothing.
    expect(await changePasswordIfHashUnchanged(t.user.id, row.password_hash, "again")).toBeNull();
  });
});
