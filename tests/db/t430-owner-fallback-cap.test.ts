/**
 * T-430: a practice-created membership is never an owner, on any path. Covers the two holes left
 * after T-376: the actor/gate fallback (`resolveCompanyActorUserId`, scheduled-send gate) and the
 * role cap (`capCompanyRoleAtLevel` capped only viewer/bookkeeper/accountant, so a stored
 * `owner` on a practice-created row stayed owner in `getUserRole`).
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
     VALUES (gen_random_uuid(), $1, 'T430', 'x', $2, $3, now() - interval '90 days') RETURNING id`,
    [email, verified, userType]
  );
  return rows[0].id;
}

async function addMember(companyId: string, userId: string, role: string) {
  const rows = await h.sql<{ id: string }>(
    `INSERT INTO company_users (id, company_id, user_id, role)
     VALUES (gen_random_uuid(), $1, $2, $3) RETURNING id`,
    [companyId, userId, role]
  );
  return rows[0].id;
}

/** A practice link at `level` plus the grant row that makes `membershipId` practice-created. */
async function linkPractice(
  companyId: string,
  userId: string,
  membershipId: string,
  level: string,
  createdMembership = true
) {
  const firmId = randomUUID();
  await h.sql(
    `INSERT INTO firms (id, name, slug, is_nr, status) VALUES ($1, 'T430 Practice', $2, false, 'active')`,
    [firmId, `t430-${firmId}`]
  );
  await h.sql(
    `INSERT INTO firm_client_links (firm_id, company_id, status, access_level, accepted_at)
     VALUES ($1, $2, 'active', $3, now())`,
    [firmId, companyId, level]
  );
  await h.sql(
    `INSERT INTO firm_company_grants (firm_id, user_id, company_id, created_membership, membership_id)
     VALUES ($1, $2, $3, $4, $5)`,
    [firmId, userId, companyId, createdMembership, membershipId]
  );
}

async function enforceVerification() {
  vi.stubEnv("RESEND_API_KEY", "re_test_key");
  vi.stubEnv("EMAIL_VERIFICATION_GRACE_DAYS", "0");
  const { setEmailTransportOverride } = await import("../../server/outbox");
  setEmailTransportOverride({
    name: "test",
    send: (async () => ({ providerMessageId: "msg-t430" })) as never,
  });
}

describe("T-430 scheduled-send gate and actor fallback", () => {
  it("no direct owner: a verified portal user with an owner row does not let the send through", async () => {
    const t = await h.createTenant();
    const { canCompanySendExternalEmail } =
      await import("../../server/services/security/scheduled-send-gate");
    const { storage } = await import("../../server/storage");
    await enforceVerification();

    // The company has no direct member at all, only a verified portal user holding an owner row.
    await h.sql(`DELETE FROM company_users WHERE company_id = $1 AND user_id = $2`, [
      t.company.id,
      t.user.id,
    ]);
    const portalId = await addUser("portal-t430@example.com", "client_portal", true);
    await addMember(t.company.id, portalId, "owner");

    expect(await storage.getCompanyOwnerUserIds(t.company.id)).toEqual([]);
    expect(await storage.resolveCompanySendGateUserId(t.company.id)).toBeNull();
    expect(await storage.resolveCompanyActorUserId(t.company.id)).not.toBe(portalId);
    const decision = await canCompanySendExternalEmail(t.company.id);
    expect(decision).toMatchObject({ allowed: true, userId: null });
  });

  it("no direct owner: verified practice staff never stand in for the account holder", async () => {
    const t = await h.createTenant();
    const { canCompanySendExternalEmail } =
      await import("../../server/services/security/scheduled-send-gate");
    const { storage } = await import("../../server/storage");
    await enforceVerification();

    // The real member is now an unverified accountant; a verified practice member holds a stored
    // owner row behind a full link.
    await h.sql(`UPDATE company_users SET role = 'accountant' WHERE company_id = $1`, [
      t.company.id,
    ]);
    await h.sql(`UPDATE users SET email_verified = false WHERE id = $1`, [t.user.id]);
    const staffId = await addUser("staff-t430@example.com", "customer", true);
    const membershipId = await addMember(t.company.id, staffId, "owner");
    await linkPractice(t.company.id, staffId, membershipId, "full");

    expect(await storage.getCompanyOwnerUserIds(t.company.id)).toEqual([]);
    expect(await storage.resolveCompanySendGateUserId(t.company.id)).toBe(t.user.id);
    const blocked = await canCompanySendExternalEmail(t.company.id);
    expect(blocked.allowed).toBe(false);
    expect(blocked.userId).toBe(t.user.id);

    // With no direct member the oldest practice member is checked instead of skipped: verified
    // staff allow the send, unverified staff block it (they are never an owner).
    await h.sql(`DELETE FROM company_users WHERE company_id = $1 AND user_id = $2`, [
      t.company.id,
      t.user.id,
    ]);
    expect(await storage.resolveCompanySendGateUserId(t.company.id)).toBe(staffId);
    const verifiedStaff = await canCompanySendExternalEmail(t.company.id);
    expect(verifiedStaff).toMatchObject({ allowed: true, userId: staffId });
    await h.sql(`UPDATE users SET email_verified = false WHERE id = $1`, [staffId]);
    const unverifiedStaff = await canCompanySendExternalEmail(t.company.id);
    expect(unverifiedStaff).toMatchObject({ allowed: false, userId: staffId });
  });

  it("the actor prefers a direct member, falls back to practice staff, never to a portal user", async () => {
    const t = await h.createTenant();
    const { storage } = await import("../../server/storage");

    const staffId = await addUser("actor-staff-t430@example.com", "customer", true);
    const membershipId = await addMember(t.company.id, staffId, "owner");
    await linkPractice(t.company.id, staffId, membershipId, "view");
    const portalId = await addUser("actor-portal-t430@example.com", "client_portal", true);
    await addMember(t.company.id, portalId, "owner");

    // Even when the practice row is older than the direct owner's, the direct owner wins.
    await h.sql(`UPDATE company_users SET created_at = now() - interval '1 day' WHERE id = $1`, [
      membershipId,
    ]);
    for (let i = 0; i < 3; i++) {
      expect(await storage.resolveCompanyActorUserId(t.company.id)).toBe(t.user.id);
    }

    // No direct member left: practice staff may still be the created_by actor, the portal user not.
    await h.sql(`DELETE FROM company_users WHERE company_id = $1 AND user_id = $2`, [
      t.company.id,
      t.user.id,
    ]);
    expect(await storage.resolveCompanyActorUserId(t.company.id)).toBe(staffId);
  });
});

describe("T-430 owner role cap for practice-linked memberships", () => {
  it("a stored owner row behind a view link is a viewer: reads pass, writes get 403", async () => {
    const t = await h.createTenant();
    const staff = await h.createTenant({ name: "T430Staff" });
    const { storage } = await import("../../server/storage");
    await h.sql(`DELETE FROM company_users WHERE company_id = $1 AND user_id = $2`, [
      staff.company.id,
      staff.user.id,
    ]);
    const membershipId = await addMember(t.company.id, staff.user.id, "owner");
    await linkPractice(t.company.id, staff.user.id, membershipId, "view");

    expect((await storage.getUserRole(t.company.id, staff.user.id))?.role).toBe("viewer");
    expect((await staff.as.get(`/api/companies/${t.company.id}/accounts`)).status).toBe(200);
    const write = await staff.as.post(`/api/companies/${t.company.id}/accounts`, {
      code: "9430",
      nameEn: "T430 probe",
      type: "expense",
      subType: "operating_expense",
    });
    expect(write.status).toBe(403);
    expect(
      (await staff.as.patch(`/api/companies/${t.company.id}`, { name: "Hijack" })).status
    ).toBe(403);
  });

  it("a stored owner row behind a full link is an accountant, not an owner", async () => {
    const t = await h.createTenant();
    const staff = await h.createTenant({ name: "T430Full" });
    const { storage } = await import("../../server/storage");
    await h.sql(`DELETE FROM company_users WHERE company_id = $1 AND user_id = $2`, [
      staff.company.id,
      staff.user.id,
    ]);
    const membershipId = await addMember(t.company.id, staff.user.id, "owner");
    await linkPractice(t.company.id, staff.user.id, membershipId, "full");

    expect((await storage.getUserRole(t.company.id, staff.user.id))?.role).toBe("accountant");
    expect(
      (await staff.as.patch(`/api/companies/${t.company.id}`, { name: "Hijack" })).status
    ).toBe(403);
  });

  it("a real direct owner who is also practice-linked keeps owner", async () => {
    const t = await h.createTenant();
    const { storage } = await import("../../server/storage");
    const [membership] = await h.sql<{ id: string }>(
      `SELECT id FROM company_users WHERE company_id = $1 AND user_id = $2`,
      [t.company.id, t.user.id]
    );
    // The grant adopted an existing direct membership (created_membership = false).
    await linkPractice(t.company.id, t.user.id, membership.id, "view", false);

    expect((await storage.getUserRole(t.company.id, t.user.id))?.role).toBe("owner");
    expect(await storage.getCompanyOwnerUserIds(t.company.id)).toEqual([t.user.id]);
  });
});

describe("T-430 approver and employee on practice-created memberships", () => {
  async function practiceStaff(level: string, role: string) {
    const t = await h.createTenant();
    const staff = await h.createTenant({ name: "T430Team" });
    await h.sql(`DELETE FROM company_users WHERE company_id = $1 AND user_id = $2`, [
      staff.company.id,
      staff.user.id,
    ]);
    const membershipId = await addMember(t.company.id, staff.user.id, role);
    await linkPractice(t.company.id, staff.user.id, membershipId, level);
    return { t, staff, membershipId };
  }

  it.each([
    ["view", "approver"],
    ["bookkeeping", "approver"],
    ["full", "approver"],
    ["bookkeeping", "employee"],
    ["full", "employee"],
  ])("the Team PUT refuses %s-link staff -> %s (422 ROLE_NOT_GRANTABLE)", async (level, role) => {
    const { t, membershipId } = await practiceStaff(level, "viewer");
    const res = await t.as.put(`/api/companies/${t.company.id}/team/${membershipId}`, { role });
    expect(res.status, res.text).toBe(422);
    expect(res.text).toContain("ROLE_NOT_GRANTABLE");
    const [row] = await h.sql<{ role: string }>(`SELECT role FROM company_users WHERE id = $1`, [
      membershipId,
    ]);
    expect(row.role).toBe("viewer");
  });

  it("the Team PUT still sets approver on a direct member", async () => {
    const t = await h.createTenant();
    const member = await h.createTenant({ name: "T430Direct" });
    const membershipId = await addMember(t.company.id, member.user.id, "viewer");
    const res = await t.as.put(`/api/companies/${t.company.id}/team/${membershipId}`, {
      role: "approver",
    });
    expect(res.status, res.text).toBe(200);
  });

  it("a stored approver behind a view link is a viewer: no account write, no bill payment", async () => {
    const { t, staff } = await practiceStaff("view", "approver");
    const { storage } = await import("../../server/storage");
    expect((await storage.getUserRole(t.company.id, staff.user.id))?.role).toBe("viewer");
    const accounts = await staff.as.post(`/api/companies/${t.company.id}/accounts`, {
      code: "9431",
      nameEn: "T430 approver probe",
      type: "expense",
      subType: "operating_expense",
    });
    expect(accounts.status).toBe(403);
    const [bill] = await h.sql<{ id: string }>(
      `INSERT INTO vendor_bills (company_id, vendor_name, bill_date) VALUES ($1, 'T430 vendor', now()) RETURNING id`,
      [t.company.id]
    );
    const pay = await staff.as.post(`/api/bills/${bill.id}/payments`, { amount: 1 });
    expect(pay.status, pay.text).toBe(403);
  });
});

describe("T-430 firm-owner actor fallback needs an in-force NR link", () => {
  it("returns an NR firm owner only while the NR link is in force, oldest first", async () => {
    const t = await h.createTenant();
    const first = await h.createTenant({ name: "T430NRa", firmRole: "firm_owner" });
    await h.createTenant({ name: "T430NRb", firmRole: "firm_owner" });
    const { storage } = await import("../../server/storage");
    const { NR_FIRM_ID } = await import("../../server/services/firm/scope");
    await h.sql(`DELETE FROM company_users WHERE company_id = $1`, [t.company.id]);
    await h.sql(`UPDATE companies SET company_type = 'client' WHERE id = $1`, [t.company.id]);

    // No link at all: no firm owner may act for the company.
    expect(await storage.resolveCompanyActorUserId(t.company.id)).toBeNull();

    const [link] = await h.sql<{ id: string }>(
      `INSERT INTO firm_client_links (company_id, firm_id, status) VALUES ($1, $2, 'active') RETURNING id`,
      [t.company.id, NR_FIRM_ID]
    );
    await h.sql(`UPDATE users SET created_at = now() - interval '30 days' WHERE id = $1`, [
      first.user.id,
    ]);
    for (let i = 0; i < 2; i++) {
      expect(await storage.resolveCompanyActorUserId(t.company.id)).toBe(first.user.id);
    }

    await h.sql(`UPDATE firm_client_links SET status = 'revoked' WHERE id = $1`, [link.id]);
    expect(await storage.resolveCompanyActorUserId(t.company.id)).toBeNull();
  });
});
