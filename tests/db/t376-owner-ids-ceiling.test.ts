/**
 * T-376: the owner ids behind the scheduled-send verification gate must be real owners: no
 * `client_portal` user, and no practice staff member whose link ceiling caps them below owner.
 */
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

afterEach(async () => {
  vi.unstubAllEnvs();
  const { setEmailTransportOverride } = await import("../../server/outbox");
  setEmailTransportOverride(null);
});

async function addUser(email: string, userType: string, verified: boolean) {
  const rows = await h.sql<{ id: string }>(
    `INSERT INTO users (id, email, name, password_hash, email_verified, user_type, created_at)
     VALUES (gen_random_uuid(), $1, 'T376', 'x', $2, $3, now() - interval '90 days') RETURNING id`,
    [email, verified, userType]
  );
  return rows[0].id;
}

async function addMember(companyId: string, userId: string) {
  const rows = await h.sql<{ id: string }>(
    `INSERT INTO company_users (id, company_id, user_id, role)
     VALUES (gen_random_uuid(), $1, $2, 'owner') RETURNING id`,
    [companyId, userId]
  );
  return rows[0].id;
}

describe("T-376 owner ids respect portal and firm grant ceilings", () => {
  it("returns only the real owner and the gate follows", async () => {
    const t = await h.createTenant();
    const { storage } = await import("../../server/storage");
    const { canCompanySendExternalEmail } =
      await import("../../server/services/security/scheduled-send-gate");

    const portalId = await addUser("portal-t376@example.com", "client_portal", true);
    await addMember(t.company.id, portalId);

    const staffId = await addUser("staff-t376@example.com", "customer", true);
    const membershipId = await addMember(t.company.id, staffId);
    const firmId = randomUUID();
    await h.sql(
      `INSERT INTO firms (id, name, slug, is_nr, status) VALUES ($1, 'T376 Practice', $2, false, 'active')`,
      [firmId, `t376-${firmId}`]
    );
    await h.sql(
      `INSERT INTO firm_client_links (firm_id, company_id, status, access_level, accepted_at)
       VALUES ($1, $2, 'active', 'view', now())`,
      [firmId, t.company.id]
    );
    await h.sql(
      `INSERT INTO firm_company_grants (firm_id, user_id, company_id, created_membership, membership_id)
       VALUES ($1, $2, $3, true, $4)`,
      [firmId, staffId, t.company.id, membershipId]
    );

    expect(await storage.getCompanyOwnerUserIds(t.company.id)).toEqual([t.user.id]);

    // The real owner is unverified past grace; the verified portal and practice rows must not
    // let the send through.
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    vi.stubEnv("EMAIL_VERIFICATION_GRACE_DAYS", "0");
    const { setEmailTransportOverride } = await import("../../server/outbox");
    setEmailTransportOverride({
      name: "test",
      send: (async () => ({ providerMessageId: "msg-t376" })) as never,
    });
    await h.sql(`UPDATE users SET email_verified = false WHERE id = $1`, [t.user.id]);
    const blocked = await canCompanySendExternalEmail(t.company.id);
    expect(blocked.allowed).toBe(false);
    expect(blocked.userId).toBe(t.user.id);

    await h.sql(`UPDATE users SET email_verified = true WHERE id = $1`, [t.user.id]);
    const ok = await canCompanySendExternalEmail(t.company.id);
    expect(ok.allowed).toBe(true);
    expect(ok.userId).toBe(t.user.id);
  });
});
