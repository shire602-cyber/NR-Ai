/**
 * T-572: an unverified account pre-registered with someone else's email must lose its password
 * and sessions when the real mailbox owner links an OAuth identity. Verified accounts are
 * untouched.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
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
    const r = await h.anon.get("/api/auth/oauth/google/callback?state=s&code=c");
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
    const r = await h.anon.get("/api/auth/oauth/google/callback?state=s&code=c");
    expect(r.status).toBe(302);
    const login = await h.anon.post("/api/auth/login", { email: t.email, password: t.password });
    expect(login.status, login.text).toBe(200);
  });
});
