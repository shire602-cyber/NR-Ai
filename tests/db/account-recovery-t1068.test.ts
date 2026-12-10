/**
 * T-1068: when the owner of a never-verified email proves the mailbox by a reset link, whatever was
 * set up on the row beforehand is removed (same cleanup as the OAuth link). A verified account keeps
 * everything on a password reset: a reset never bypasses MFA.
 */
import { describe, expect, it } from "vitest";
import { generateSync } from "otplib";
import { useHarness } from "./harness";
import { FAKE_PASSWORD } from "../fixtures/credentials/fake-credentials";

const h = useHarness();

async function resetToken(email: string): Promise<string> {
  const forgot = await h.anon.post("/api/auth/forgot-password", { email });
  expect(forgot.status, forgot.text).toBe(200);
  return new URL(forgot.body.devResetUrl).searchParams.get("token")!;
}

async function plant(t: Awaited<ReturnType<typeof h.createTenant>>) {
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
    `INSERT INTO webhook_endpoints (company_id, url, secret, events, is_active, created_by)
     VALUES ($1, 'https://example.test/hook', 'x', '*', true, $2)`,
    [t.company.id, t.user.id]
  );
  await h.sql(
    `INSERT INTO company_invitations (company_id, email, role, token_hash, invited_by, status, expires_at)
     VALUES ($1, 'planted@harness.test', 'employee', $2, $3, 'pending', now() + interval '7 days')`,
    [t.company.id, `hash-${t.user.id}`, t.user.id]
  );
  const guest = await h.createTenant({ name: "Planted Guest" });
  await h.sql(`INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'owner')`, [
    t.company.id,
    guest.user.id,
  ]);
  await h.sql(
    `INSERT INTO company_invitations (company_id, email, role, token_hash, invited_by, status,
                                      expires_at, accepted_at, accepted_user_id)
     VALUES ($1, $2, 'owner', $3, $4, 'accepted', now() + interval '7 days', now(), $5)`,
    [t.company.id, guest.email, `hash-acc-${t.user.id}`, t.user.id, guest.user.id]
  );
  return { guest };
}

describe("T-1068 password reset on an unverified account", () => {
  it("removes MFA, API keys, webhooks, invitations, granted memberships and sessions", async () => {
    const t = await h.createTenant({ name: "Recovery Unverified" });
    const login = await h.anon.post("/api/auth/login", { email: t.email, password: t.password });
    expect(login.status).toBe(200);
    const { token, refreshToken } = login.body as { token: string; refreshToken: string };
    const { guest } = await plant(t);

    const reset = await h.anon.post("/api/auth/reset-password", {
      token: await resetToken(t.email),
      password: FAKE_PASSWORD,
    });
    expect(reset.status, reset.text).toBe(200);

    expect((await h.client(token).get("/api/auth/me")).status).toBe(401);
    expect((await h.anon.post("/api/auth/refresh", { refreshToken })).status).toBe(401);
    const [u] = await h.sql(
      `SELECT mfa_enabled, mfa_secret_enc, mfa_pending_secret_enc, email_verified FROM users WHERE id = $1`,
      [t.user.id]
    );
    expect(u).toEqual({
      mfa_enabled: false,
      mfa_secret_enc: null,
      mfa_pending_secret_enc: null,
      email_verified: true,
    });
    expect(
      await h.sql(`SELECT 1 FROM user_mfa_recovery_codes WHERE user_id = $1`, [t.user.id])
    ).toHaveLength(0);
    expect(
      await h.sql(`SELECT 1 FROM api_keys WHERE created_by = $1 AND revoked_at IS NULL`, [
        t.user.id,
      ])
    ).toHaveLength(0);
    expect(
      await h.sql(`SELECT 1 FROM webhook_endpoints WHERE created_by = $1 AND is_active`, [
        t.user.id,
      ])
    ).toHaveLength(0);
    expect(
      await h.sql(
        `SELECT 1 FROM company_invitations WHERE invited_by = $1 AND status = 'pending'`,
        [t.user.id]
      )
    ).toHaveLength(0);
    // The membership the account granted is gone; the owner's own membership and company stay.
    expect(
      await h.sql(`SELECT 1 FROM company_users WHERE company_id = $1 AND user_id = $2`, [
        t.company.id,
        guest.user.id,
      ])
    ).toHaveLength(0);
    expect(
      await h.sql(`SELECT 1 FROM company_users WHERE company_id = $1 AND user_id = $2`, [
        t.company.id,
        t.user.id,
      ])
    ).toHaveLength(1);
    expect(await h.sql(`SELECT 1 FROM companies WHERE id = $1`, [t.company.id])).toHaveLength(1);
    const relogin = await h.anon.post("/api/auth/login", {
      email: t.email,
      password: FAKE_PASSWORD,
    });
    expect(relogin.status, relogin.text).toBe(200);
  });

  it("keeps MFA, keys and memberships when the account was already verified", async () => {
    const t = await h.createTenant({ name: "Recovery Verified", emailVerified: true });
    const { guest } = await plant(t);
    const reset = await h.anon.post("/api/auth/reset-password", {
      token: await resetToken(t.email),
      password: FAKE_PASSWORD,
    });
    expect(reset.status, reset.text).toBe(200);
    const [u] = await h.sql(`SELECT mfa_enabled FROM users WHERE id = $1`, [t.user.id]);
    expect(u.mfa_enabled).toBe(true);
    expect(
      await h.sql(`SELECT 1 FROM api_keys WHERE created_by = $1 AND revoked_at IS NULL`, [
        t.user.id,
      ])
    ).toHaveLength(1);
    expect(
      await h.sql(`SELECT 1 FROM webhook_endpoints WHERE created_by = $1 AND is_active`, [
        t.user.id,
      ])
    ).toHaveLength(1);
    expect(
      await h.sql(`SELECT 1 FROM company_users WHERE company_id = $1 AND user_id = $2`, [
        t.company.id,
        guest.user.id,
      ])
    ).toHaveLength(1);
    // MFA is still demanded at sign-in after the reset.
    const relogin = await h.anon.post("/api/auth/login", {
      email: t.email,
      password: FAKE_PASSWORD,
    });
    expect(relogin.body.token ?? null).toBeNull();
  });
});

describe("T-1068 credentials wait for a proven mailbox", () => {
  const keyBody = { name: "Gate", scopes: ["read:accounts"] };
  const hook = { url: "https://example.test/gate", events: "*" };

  it("refuses API keys, webhooks and MFA on an unverified account while gating is on", async () => {
    const prior = { key: process.env.RESEND_API_KEY, flag: process.env.EMAIL_VERIFICATION_ENFORCE };
    process.env.RESEND_API_KEY = "re_test_t1068";
    delete process.env.EMAIL_VERIFICATION_ENFORCE;
    try {
      const t = await h.createTenant({ name: "Gate Unverified" });
      const key = await t.as.post(`/api/companies/${t.company.id}/api-keys`, keyBody);
      expect(key.status).toBe(403);
      expect(key.body.code).toBe("EMAIL_VERIFICATION_REQUIRED_FIRST");
      const web = await t.as.post(`/api/companies/${t.company.id}/webhooks`, hook);
      expect(web.status).toBe(403);
      expect(web.body.code).toBe("EMAIL_VERIFICATION_REQUIRED_FIRST");
      const mfa = await t.as.post("/api/auth/mfa/enroll", {});
      expect(mfa.status).toBe(403);
      expect(mfa.body.code).toBe("EMAIL_VERIFICATION_REQUIRED_FIRST");

      const ok = await h.createTenant({ name: "Gate Verified", emailVerified: true });
      expect((await ok.as.post(`/api/companies/${ok.company.id}/api-keys`, keyBody)).status).toBe(
        201
      );
      expect((await ok.as.post("/api/auth/mfa/enroll", {})).status).toBe(200);

      // Flag off: the owner runs without enforcement, so nobody is locked out.
      process.env.EMAIL_VERIFICATION_ENFORCE = "false";
      const off = await h.createTenant({ name: "Gate Off" });
      expect((await off.as.post(`/api/companies/${off.company.id}/api-keys`, keyBody)).status).toBe(
        201
      );
      expect((await off.as.post("/api/auth/mfa/enroll", {})).status).toBe(200);
    } finally {
      for (const [name, v] of [
        ["RESEND_API_KEY", prior.key],
        ["EMAIL_VERIFICATION_ENFORCE", prior.flag],
      ] as const) {
        if (v === undefined) delete process.env[name];
        else process.env[name] = v;
      }
    }
  });
});
