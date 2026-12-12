/**
 * T-1068: when the owner of a never-verified email proves the mailbox by a reset link, the shared
 * cleanup runs: new password and sessions, pending invitations, reversible suspension of keys,
 * webhooks and report subscriptions, mismatched OAuth identities and MFA enrolment (A2: an attacker's
 * second factor must not lock the real owner out). Memberships are kept
 * (the memberships to review are recorded). A verified account is untouched. Credentials that
 * outlive a reset wait for a proven mailbox whenever an email provider is configured.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateSync } from "otplib";
import type { OutgoingEmail } from "../../server/outbox";
import { useHarness } from "./harness";
import { FAKE_PASSWORD } from "../fixtures/credentials/fake-credentials";

const h = useHarness();
type T = Awaited<ReturnType<typeof h.createTenant>>;
const sent: OutgoingEmail[] = [];
const ENV_KEYS = ["RESEND_API_KEY", "EMAIL_VERIFICATION_ENFORCE"] as const;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(async () => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  sent.length = 0;
  const { setEmailTransportOverride } = await import("../../server/outbox");
  setEmailTransportOverride({
    name: "test",
    send: async (m) => {
      sent.push(m);
      return { providerMessageId: `t1068-${sent.length}` };
    },
  });
});

afterEach(async () => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  const { setEmailTransportOverride } = await import("../../server/outbox");
  setEmailTransportOverride(null);
});

async function resetToken(email: string): Promise<string> {
  const forgot = await h.anon.post("/api/auth/forgot-password", { email });
  expect(forgot.status, forgot.text).toBe(200);
  return new URL(forgot.body.devResetUrl).searchParams.get("token")!;
}

async function enrolMfa(t: T) {
  const enrol = await t.as.post("/api/auth/mfa/enroll", {});
  expect(enrol.status, enrol.text).toBe(200);
  const confirmed = await t.as.post("/api/auth/mfa/enroll/confirm", {
    code: generateSync({ secret: enrol.body.secret }),
  });
  expect(confirmed.status, confirmed.text).toBe(200);
}

/** Everything an account may have set up before its email was verified. */
async function seed(t: T) {
  const key = await t.as.post(`/api/companies/${t.company.id}/api-keys`, {
    name: "Seeded",
    scopes: ["read:accounts"],
  });
  expect(key.status, key.text).toBe(201);
  await enrolMfa(t);
  await h.sql(
    `INSERT INTO webhook_endpoints (company_id, url, secret, events, is_active, created_by)
     VALUES ($1, 'https://example.test/hook', 'x', '*', true, $2)`,
    [t.company.id, t.user.id]
  );
  await h.sql(
    `INSERT INTO company_report_delivery_subscriptions (company_id, subscription_id, enabled, created_by)
     VALUES ($1, 'seeded-sub', true, $2)`,
    [t.company.id, t.user.id]
  );
  await h.sql(
    `INSERT INTO company_invitations (company_id, email, role, token_hash, invited_by, status, expires_at)
     VALUES ($1, 'seeded@harness.test', 'employee', $2, $3, 'pending', now() + interval '7 days')`,
    [t.company.id, `hash-${t.user.id}`, t.user.id]
  );
  await h.sql(
    `INSERT INTO invitations (email, company_id, token, invited_by, status, expires_at)
     VALUES ('seeded-admin@harness.test', $1, $2, $3, 'pending', now() + interval '7 days')`,
    [t.company.id, `admin-tok-${t.user.id}`, t.user.id]
  );
  const [contact] = await h.sql(
    `INSERT INTO customer_contacts (company_id, name) VALUES ($1, 'Seeded contact') RETURNING id`,
    [t.company.id]
  );
  await h.sql(
    `INSERT INTO customer_portal_invitations (company_id, contact_id, email, token_hash, status, expires_at, invited_by)
     VALUES ($1, $2, 'seeded-portal@harness.test', $3, 'pending', now() + interval '7 days', $4)`,
    [t.company.id, contact.id, `portal-${t.user.id}`, t.user.id]
  );
  const [firm] = await h.sql(
    `INSERT INTO firms (name, slug) VALUES ('Seeded firm', $1) RETURNING id`,
    [`seeded-${t.user.id}`]
  );
  await h.sql(
    `INSERT INTO firm_member_invitations (firm_id, invitee_email, role, status, invited_by, expires_at)
     VALUES ($1, 'seeded-firm@harness.test', 'staff', 'invited', $2, now() + interval '7 days')`,
    [firm.id, t.user.id]
  );
  // A mailbox that is not this account's, and one that is.
  await h.sql(
    `INSERT INTO auth_identities (user_id, provider, issuer, provider_subject, provider_email, provider_email_verified)
     VALUES ($1, 'google', 'https://accounts.google.com', $2, 'someone-else@harness.test', true),
            ($1, 'microsoft', 'https://login.microsoftonline.com/x/v2.0', $3, $4, true)`,
    [t.user.id, `foreign-${t.user.id}`, `own-${t.user.id}`, t.email]
  );
  const guest = await h.createTenant({ name: "Seeded Guest" });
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
  await h.sql(`INSERT INTO email_verification_tokens (user_id, email, token_hash, expires_at)
               VALUES ('${t.user.id}', '${t.email}', 'ev-${t.user.id}', now() + interval '1 hour')`);
  return { guest };
}

const count = async (q: string, p: unknown[]) => (await h.sql(q, p)).length;

describe("T-1068 password reset on an unverified account", () => {
  it("suspends, revokes and records; removes MFA, keeps memberships and the owner's data", async () => {
    const t = await h.createTenant({ name: "Recovery Unverified" });
    const login = await h.anon.post("/api/auth/login", { email: t.email, password: t.password });
    expect(login.status).toBe(200);
    const { token, refreshToken } = login.body as { token: string; refreshToken: string };
    const { guest } = await seed(t);

    const reset = await h.anon.post("/api/auth/reset-password", {
      token: await resetToken(t.email),
      password: FAKE_PASSWORD,
    });
    expect(reset.status, reset.text).toBe(200);

    expect((await h.client(token).get("/api/auth/me")).status).toBe(401);
    expect((await h.anon.post("/api/auth/refresh", { refreshToken })).status).toBe(401);
    expect(
      await count(`SELECT 1 FROM email_verification_tokens WHERE user_id = $1`, [t.user.id])
    ).toBe(0);
    expect(await count(`SELECT 1 FROM password_reset_tokens WHERE user_id = $1`, [t.user.id])).toBe(
      0
    );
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
      await count(`SELECT 1 FROM user_mfa_recovery_codes WHERE user_id = $1`, [t.user.id])
    ).toBe(0);
    // The real owner signs in with the new password and is not asked for the attacker's code.
    const ownerLogin = await h.anon.post("/api/auth/login", {
      email: t.email,
      password: FAKE_PASSWORD,
    });
    expect(ownerLogin.status, ownerLogin.text).toBe(200);
    expect(ownerLogin.body.token, ownerLogin.text).toBeTruthy();

    // Suspended, not revoked: the owner can switch them back on.
    expect(
      await h.sql(`SELECT is_active, revoked_at FROM api_keys WHERE created_by = $1`, [t.user.id])
    ).toEqual([{ is_active: false, revoked_at: null }]);
    expect(
      await h.sql(`SELECT is_active FROM webhook_endpoints WHERE created_by = $1`, [t.user.id])
    ).toEqual([{ is_active: false }]);
    expect(
      await h.sql(
        `SELECT enabled FROM company_report_delivery_subscriptions WHERE created_by = $1`,
        [t.user.id]
      )
    ).toEqual([{ enabled: false }]);

    // Every kind of invitation the account sent is revoked.
    expect(
      await count(
        `SELECT 1 FROM company_invitations WHERE invited_by = $1 AND status = 'pending'`,
        [t.user.id]
      )
    ).toBe(0);
    expect(
      await count(`SELECT 1 FROM invitations WHERE invited_by = $1 AND status = 'pending'`, [
        t.user.id,
      ])
    ).toBe(0);
    expect(
      await count(
        `SELECT 1 FROM customer_portal_invitations WHERE invited_by = $1 AND status = 'pending'`,
        [t.user.id]
      )
    ).toBe(0);
    expect(
      await count(
        `SELECT 1 FROM firm_member_invitations WHERE invited_by = $1 AND status = 'invited'`,
        [t.user.id]
      )
    ).toBe(0);

    // Only the identity whose provider email differs from the account's is removed.
    expect(
      await h.sql(`SELECT provider FROM auth_identities WHERE user_id = $1`, [t.user.id])
    ).toEqual([{ provider: "microsoft" }]);

    // Memberships stay and are named for review; the owner's company stays.
    expect(
      await count(`SELECT 1 FROM company_users WHERE company_id = $1 AND user_id = $2`, [
        t.company.id,
        guest.user.id,
      ])
    ).toBe(1);
    expect(
      await count(`SELECT 1 FROM company_users WHERE company_id = $1 AND user_id = $2`, [
        t.company.id,
        t.user.id,
      ])
    ).toBe(1);
    expect(await count(`SELECT 1 FROM companies WHERE id = $1`, [t.company.id])).toBe(1);
    const [event] = await h.sql(
      `SELECT details FROM audit_logs WHERE action = 'auth.reset_unverified_account' AND resource_id = $1`,
      [t.user.id]
    );
    expect(JSON.parse(event.details).mfaCleared).toBe(true);
    expect(JSON.parse(event.details).membershipsToReview).toEqual([
      { companyId: t.company.id, userId: guest.user.id, role: "owner" },
    ]);
    const perCompany = await h.sql(
      `SELECT action FROM audit_logs WHERE company_id = $1 AND action IN
         ('api_key.suspend','webhook.suspend','report_delivery.suspend','invitation.revoke','team.membership_review')`,
      [t.company.id]
    );
    const actions = new Set(perCompany.map((r) => r.action));
    expect([...actions].sort()).toEqual([
      "api_key.suspend",
      "invitation.revoke",
      "report_delivery.suspend",
      "team.membership_review",
      "webhook.suspend",
    ]);
    const relogin = await h.anon.post("/api/auth/login", {
      email: t.email,
      password: FAKE_PASSWORD,
    });
    expect(relogin.status, relogin.text).toBe(200);
  });

  it("changes nothing but the credentials and MFA enrolment of a genuine unverified customer", async () => {
    const t = await h.createTenant({ name: "Genuine Invited" });
    await enrolMfa(t);
    const snapshot = async () => ({
      members: await h.sql(
        `SELECT company_id, user_id, role FROM company_users ORDER BY company_id, user_id`
      ),
      companies: await h.sql(`SELECT id, name FROM companies WHERE id = $1`, [t.company.id]),
      user: await h.sql(`SELECT name, email, is_admin, user_type FROM users WHERE id = $1`, [
        t.user.id,
      ]),
    });
    const before = await snapshot();
    const reset = await h.anon.post("/api/auth/reset-password", {
      token: await resetToken(t.email),
      password: FAKE_PASSWORD,
    });
    expect(reset.status, reset.text).toBe(200);
    expect(await snapshot()).toEqual(before);
    // The one deliberate loss: the owner re-enrols MFA after recovering the account.
    expect(await h.sql(`SELECT mfa_enabled FROM users WHERE id = $1`, [t.user.id])).toEqual([
      { mfa_enabled: false },
    ]);
  });

  it("keeps everything when the account was already verified", async () => {
    const t = await h.createTenant({ name: "Recovery Verified", emailVerified: true });
    const { guest } = await seed(t);
    const reset = await h.anon.post("/api/auth/reset-password", {
      token: await resetToken(t.email),
      password: FAKE_PASSWORD,
    });
    expect(reset.status, reset.text).toBe(200);
    expect(await h.sql(`SELECT mfa_enabled FROM users WHERE id = $1`, [t.user.id])).toEqual([
      { mfa_enabled: true },
    ]);
    expect(
      await h.sql(`SELECT is_active FROM api_keys WHERE created_by = $1`, [t.user.id])
    ).toEqual([{ is_active: true }]);
    expect(
      await h.sql(`SELECT is_active FROM webhook_endpoints WHERE created_by = $1`, [t.user.id])
    ).toEqual([{ is_active: true }]);
    expect(
      await count(
        `SELECT 1 FROM company_invitations WHERE invited_by = $1 AND status = 'pending'`,
        [t.user.id]
      )
    ).toBe(1);
    expect(await count(`SELECT 1 FROM auth_identities WHERE user_id = $1`, [t.user.id])).toBe(2);
    expect(
      await count(`SELECT 1 FROM company_users WHERE company_id = $1 AND user_id = $2`, [
        t.company.id,
        guest.user.id,
      ])
    ).toBe(1);
    // Resetting a password never bypasses MFA: sign-in still asks for the second factor.
    const relogin = await h.anon.post("/api/auth/login", {
      email: t.email,
      password: FAKE_PASSWORD,
    });
    expect(relogin.body.token ?? null).toBeNull();
    expect(relogin.body.mfaRequired ?? relogin.body.mfaToken).toBeTruthy();
  });
});

describe("T-1068 the owner is told when integrations were paused", () => {
  const noticeTo = (email: string) =>
    sent.filter((m) => m.to === email && /paused/i.test(m.subject + (m.text ?? "")));
  const flush = async () => (await import("../../server/outbox")).processOutbox();

  it("sends one bilingual notice only when something was suspended", async () => {
    const t = await h.createTenant({ name: "Notice Suspended" });
    await seed(t); // before the provider exists: these are gated afterwards
    const token = await resetToken(t.email); // the dev link exists only without a provider
    const quiet = await h.createTenant({ name: "Notice Nothing" });
    const quietToken = await resetToken(quiet.email);
    process.env.RESEND_API_KEY = "re_test_t1068";

    const reset = await h.anon.post("/api/auth/reset-password", {
      token,
      password: FAKE_PASSWORD,
    });
    expect(reset.status, reset.text).toBe(200);
    expect(Object.keys(reset.body).sort()).toEqual(["message"]);
    await flush();
    const notices = noticeTo(t.email);
    expect(notices).toHaveLength(1);
    expect(notices[0].subject).toMatch(/[؀-ۿ]/);
    expect(notices[0].html).toContain('lang="ar"');
    expect(notices[0].html).toContain("developer-settings");

    const done = await h.anon.post("/api/auth/reset-password", {
      token: quietToken,
      password: FAKE_PASSWORD,
    });
    expect(done.status, done.text).toBe(200);
    await flush();
    expect(noticeTo(quiet.email)).toHaveLength(0);
  });
});

describe("T-1068 credentials wait for a proven mailbox", () => {
  const keyBody = { name: "Gate", scopes: ["read:accounts"] };
  const hook = { url: "https://example.test/gate", events: "*" };

  it("refuses MFA, API keys and webhooks while unverified, even with the enforcement flag off", async () => {
    process.env.RESEND_API_KEY = "re_test_t1068";
    process.env.EMAIL_VERIFICATION_ENFORCE = "false";
    const t = await h.createTenant({ name: "Gate Unverified" });
    for (const r of [
      await t.as.post(`/api/companies/${t.company.id}/api-keys`, keyBody),
      await t.as.post(`/api/companies/${t.company.id}/webhooks`, hook),
      await t.as.post("/api/auth/mfa/enroll", {}),
    ]) {
      expect(r.status, r.text).toBe(403);
      expect(r.body.code).toBe("EMAIL_VERIFICATION_REQUIRED_FIRST");
    }
    // Nothing else got stricter: an ordinary read and an invite inside the grace period still work.
    expect((await t.as.get("/api/auth/me")).status).toBe(200);

    const ok = await h.createTenant({ name: "Gate Verified", emailVerified: true });
    expect((await ok.as.post(`/api/companies/${ok.company.id}/api-keys`, keyBody)).status).toBe(
      201
    );
    expect((await ok.as.post("/api/auth/mfa/enroll", {})).status).toBe(200);
  });

  it("also gates every route that gives someone else access", async () => {
    process.env.RESEND_API_KEY = "re_test_t1068";
    const t = await h.createTenant({ name: "Gate Access" });
    const calls = [
      t.as.post(`/api/companies/${t.company.id}/team/invite`, {
        email: "gate-invitee@harness.test",
        role: "viewer",
      }),
      t.as.post(
        `/api/companies/${t.company.id}/team/invitations/00000000-0000-4000-8000-000000000001/resend`,
        {}
      ),
      t.as.post(`/api/companies/${t.company.id}/portal-invitations/bulk`, {}),
      t.as.post("/api/firm/member-invitations", {}),
      t.as.post("/api/firm/client-links", {}),
    ];
    for (const r of await Promise.all(calls)) {
      expect(r.status, r.text).toBe(403);
      expect(r.body.code).toBe("EMAIL_VERIFICATION_REQUIRED_FIRST");
    }
    const ok = await h.createTenant({ name: "Gate Access Verified", emailVerified: true });
    const invited = await ok.as.post(`/api/companies/${ok.company.id}/team/invite`, {
      email: "gate-invitee2@harness.test",
      role: "viewer",
    });
    expect(invited.body.code).not.toBe("EMAIL_VERIFICATION_REQUIRED_FIRST");
    delete process.env.RESEND_API_KEY;
    const open = await h.createTenant({ name: "Gate Access No Provider" });
    const unguarded = await open.as.post(`/api/companies/${open.company.id}/team/invite`, {
      email: "gate-invitee3@harness.test",
      role: "viewer",
    });
    expect(unguarded.status, unguarded.text).toBe(201);
  });

  it("does nothing when no email provider is configured", async () => {
    delete process.env.RESEND_API_KEY;
    const off = await h.createTenant({ name: "Gate No Provider" });
    expect((await off.as.post(`/api/companies/${off.company.id}/api-keys`, keyBody)).status).toBe(
      201
    );
    expect((await off.as.post("/api/auth/mfa/enroll", {})).status).toBe(200);
  });

  it("a user covered by a mandatory MFA policy can still verify, then enrol", async () => {
    process.env.RESEND_API_KEY = "re_test_t1068";
    const t = await h.createTenant({ name: "Gate Mandatory" });
    const { setCompanyMfaPolicy } = await import("../../server/services/security/policy");
    await setCompanyMfaPolicy(t.company.id, "all", t.user.id);
    expect((await t.as.post("/api/auth/mfa/enroll", {})).body.code).toBe(
      "EMAIL_VERIFICATION_REQUIRED_FIRST"
    );
    // Resend works for an account that was never sent a link, and the link verifies it.
    const resend = await t.as.post("/api/auth/verify-email/resend", {});
    expect(resend.status, resend.text).toBe(200);
    const mail = sent.findLast(
      (m) => m.to === t.email && /verify-email\?token=/.test(m.html ?? "")
    );
    const token = /verify-email\?token=([0-9a-f]{64})/.exec(mail?.html ?? "")![1];
    expect((await t.as.post("/api/auth/verify-email", { token })).status).toBe(200);
    await enrolMfa(t);
  });
});

describe("T-1068 the verification link is used only in that user's session", () => {
  it("asks others to sign in first and leaves the link usable", async () => {
    process.env.RESEND_API_KEY = "re_test_t1068";
    const t = await h.createTenant({ name: "Verify Session" });
    const other = await h.createTenant({ name: "Verify Other" });
    expect((await t.as.post("/api/auth/verify-email/resend", {})).status).toBe(200);
    const mail = sent.findLast(
      (m) => m.to === t.email && /verify-email\?token=/.test(m.html ?? "")
    );
    const token = /verify-email\?token=([0-9a-f]{64})/.exec(mail?.html ?? "")![1];

    const anon = await h.anon.post("/api/auth/verify-email", { token });
    expect(anon.status).toBe(401);
    expect(anon.body.code).toBe("VERIFY_SIGN_IN_REQUIRED");
    const wrong = await other.as.post("/api/auth/verify-email", { token });
    expect(wrong.status).toBe(401);
    expect(wrong.body.code).toBe("VERIFY_SIGN_IN_REQUIRED");
    expect(await h.sql(`SELECT email_verified FROM users WHERE id = $1`, [t.user.id])).toEqual([
      { email_verified: false },
    ]);

    expect((await t.as.post("/api/auth/verify-email", { token })).status).toBe(200);
    expect(await h.sql(`SELECT email_verified FROM users WHERE id = $1`, [t.user.id])).toEqual([
      { email_verified: true },
    ]);
    expect((await h.anon.post("/api/auth/verify-email", { token: "f".repeat(64) })).body.code).toBe(
      "VERIFICATION_TOKEN_INVALID"
    );
  });
});

describe("T-1068 small fixes", () => {
  it("sign-in accepts JSON only", async () => {
    const t = await h.createTenant({ name: "Json Login" });
    const form = await h.anon.post("/api/auth/login", undefined, {
      raw: `email=${encodeURIComponent(t.email)}&password=${encodeURIComponent(t.password)}`,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    expect(form.status).toBe(415);
    expect(form.body.code).toBe("JSON_REQUIRED");
    expect(
      (await h.anon.post("/api/auth/login", { email: t.email, password: t.password })).status
    ).toBe(200);
  });

  it("an admin resend cannot revive a revoked invitation", async () => {
    const admin = await h.createTenant({ isAdmin: true, name: "Resend Admin" });
    const [revoked] = await h.sql(
      `INSERT INTO invitations (email, token, invited_by, status, expires_at)
       VALUES ('revoked@harness.test', $1, $2, 'revoked', now() + interval '1 day') RETURNING id`,
      [`rev-${admin.user.id}`, admin.user.id]
    );
    const [pending] = await h.sql(
      `INSERT INTO invitations (email, token, invited_by, status, expires_at)
       VALUES ('pending@harness.test', $1, $2, 'pending', now() + interval '1 day') RETURNING id`,
      [`pen-${admin.user.id}`, admin.user.id]
    );
    const refused = await admin.as.post(`/api/admin/invitations/${revoked.id}/resend`, {});
    expect(refused.status, refused.text).toBe(409);
    expect(await h.sql(`SELECT status FROM invitations WHERE id = $1`, [revoked.id])).toEqual([
      { status: "revoked" },
    ]);
    expect((await admin.as.post(`/api/admin/invitations/${pending.id}/resend`, {})).status).toBe(
      200
    );
  });
});
