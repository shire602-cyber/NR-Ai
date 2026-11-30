/**
 * T-166: the "owners_admins" company MFA policy also covers assigned NR firm_owner / firm_admin
 * staff who have no company_users row (they hold full client access but have no membership role
 * to test). Under "all" they were already covered; non-admin members stay outside "owners_admins".
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

async function setup(name: string, { keepRow = false } = {}) {
  const owner = await h.createTenant({ name: `${name} Owner`, firmRole: "firm_owner" });
  const client = await owner.as.post("/api/firm/clients", { name: `${name} Client` });
  expect(client.status, client.text).toBe(201);
  const companyId: string = client.body.id;
  const actor = await h.createTenant({ name: `${name} Admin`, firmRole: "firm_admin" });
  const assigned = await owner.as.post(`/api/firm/clients/${companyId}/assign-staff`, {
    staffUserId: actor.user.id,
    action: "assign",
  });
  expect(assigned.status, assigned.text).toBe(200);
  if (keepRow) {
    // Assignment gives firm staff an "accountant" membership row; it must not exempt them.
    expect(
      await h.sql("SELECT role FROM company_users WHERE company_id = $1 AND user_id = $2", [
        companyId,
        actor.user.id,
      ])
    ).toEqual([{ role: "accountant" }]);
  } else {
    await h.sql("DELETE FROM company_users WHERE company_id = $1 AND user_id = $2", [
      companyId,
      actor.user.id,
    ]);
    expect(
      await h.sql("SELECT role FROM company_users WHERE company_id = $1 AND user_id = $2", [
        companyId,
        actor.user.id,
      ])
    ).toEqual([]);
  }
  const { setCompanyMfaPolicy } = await import("../../server/services/security/policy");
  return { owner, actor, companyId, setCompanyMfaPolicy };
}

describe("T-166 owners_admins policy covers non-member NR firm staff", () => {
  it("blocks an assigned firm_admin without MFA, then lets them through once enrolled", async () => {
    const { owner, actor, companyId, setCompanyMfaPolicy } = await setup("T166 Block");
    await setCompanyMfaPolicy(companyId, "owners_admins", owner.user.id);

    const read = await actor.as.get(`/api/companies/${companyId}/accounts`);
    expect(read.status, read.text).toBe(403);
    expect(read.body).toMatchObject({
      code: "MFA_ENROLLMENT_REQUIRED",
      details: { companyId, policy: "owners_admins" },
    });
    const firmRoute = await actor.as.post("/api/firm/time-entries/start", { companyId });
    expect(firmRoute.status, firmRoute.text).toBe(403);
    expect(firmRoute.body).toMatchObject({ code: "MFA_ENROLLMENT_REQUIRED" });

    await h.sql("UPDATE users SET mfa_enabled = true WHERE id = $1", [actor.user.id]);
    expect((await actor.as.get(`/api/companies/${companyId}/accounts`)).status).toBe(200);
    expect((await actor.as.post("/api/firm/time-entries/start", { companyId })).status).toBe(201);
  });

  it("blocks an assigned firm_admin who keeps the accountant membership row", async () => {
    const { owner, actor, companyId, setCompanyMfaPolicy } = await setup("T166 Row", {
      keepRow: true,
    });
    await setCompanyMfaPolicy(companyId, "owners_admins", owner.user.id);
    const read = await actor.as.get(`/api/companies/${companyId}/accounts`);
    expect(read.status, read.text).toBe(403);
    expect(read.body).toMatchObject({ code: "MFA_ENROLLMENT_REQUIRED" });
    const firmRoute = await actor.as.post("/api/firm/time-entries/start", { companyId });
    expect(firmRoute.status, firmRoute.text).toBe(403);
    expect(firmRoute.body).toMatchObject({ code: "MFA_ENROLLMENT_REQUIRED" });
    await h.sql("UPDATE users SET mfa_enabled = true WHERE id = $1", [actor.user.id]);
    expect((await actor.as.get(`/api/companies/${companyId}/accounts`)).status).toBe(200);
    expect((await actor.as.post("/api/firm/time-entries/start", { companyId })).status).toBe(201);
  });

  it("does not cover non-admin firm roles or unassigned firm_admin under owners_admins", async () => {
    const { owner, actor, companyId, setCompanyMfaPolicy } = await setup("T166 Roles", {
      keepRow: true,
    });
    await setCompanyMfaPolicy(companyId, "owners_admins", owner.user.id);
    // Firm route: not blocked by MFA; each role gets its own RBAC outcome (viewer is read-only).
    const expected = { preparer: 201, reviewer: 201, viewer: 403 } as const;
    for (const role of ["preparer", "reviewer", "viewer"] as const) {
      await h.sql("UPDATE users SET firm_role = $2 WHERE id = $1", [actor.user.id, role]);
      const read = await actor.as.get(`/api/companies/${companyId}/accounts`);
      expect(read.body?.code, `${role}: ${read.text}`).not.toBe("MFA_ENROLLMENT_REQUIRED");
      const firmRoute = await actor.as.post("/api/firm/time-entries/start", { companyId });
      expect(firmRoute.body?.code, `${role}: ${firmRoute.text}`).not.toBe(
        "MFA_ENROLLMENT_REQUIRED"
      );
      expect(firmRoute.status, `${role}: ${firmRoute.text}`).toBe(expected[role]);
      if (role === "viewer") expect(firmRoute.body?.code, firmRoute.text).toBe("FIRM_READ_ONLY");
      await h.sql("DELETE FROM firm_time_entries WHERE user_id = $1", [actor.user.id]);
    }
    const stranger = await h.createTenant({ name: "T166 Unassigned", firmRole: "firm_admin" });
    const other = await stranger.as.get(`/api/companies/${companyId}/accounts`);
    expect(other.body?.code, other.text).not.toBe("MFA_ENROLLMENT_REQUIRED");
    const otherFirm = await stranger.as.post("/api/firm/time-entries/start", { companyId });
    expect(otherFirm.body?.code, otherFirm.text).not.toBe("MFA_ENROLLMENT_REQUIRED");
    // Unassigned: the client is not theirs, so it is a 404 (tenancy), not an MFA block.
    expect(otherFirm.status, otherFirm.text).toBe(404);
    expect(otherFirm.body?.code, otherFirm.text).toBe("CLIENT_NOT_FOUND");
  });

  it("blocks the firm_owner without MFA the same way", async () => {
    const { owner, companyId, setCompanyMfaPolicy } = await setup("T166 Owner");
    await setCompanyMfaPolicy(companyId, "owners_admins", owner.user.id);
    const read = await owner.as.get(`/api/companies/${companyId}/accounts`);
    expect(read.status, read.text).toBe(403);
    expect(read.body).toMatchObject({ code: "MFA_ENROLLMENT_REQUIRED" });
    const firmRoute = await owner.as.post("/api/firm/time-entries/start", { companyId });
    expect(firmRoute.status, firmRoute.text).toBe(403);
    expect(firmRoute.body).toMatchObject({ code: "MFA_ENROLLMENT_REQUIRED" });
  });

  it("keeps policy 'all' behaviour unchanged", async () => {
    const { owner, actor, companyId, setCompanyMfaPolicy } = await setup("T166 All");
    await setCompanyMfaPolicy(companyId, "all", owner.user.id);
    const read = await actor.as.get(`/api/companies/${companyId}/accounts`);
    expect(read.status, read.text).toBe(403);
    expect(read.body).toMatchObject({ code: "MFA_ENROLLMENT_REQUIRED" });
    await setCompanyMfaPolicy(companyId, "none", owner.user.id);
    expect((await actor.as.get(`/api/companies/${companyId}/accounts`)).status).toBe(200);
  });

  it("does not cover a non-admin member under owners_admins", async () => {
    const { owner, companyId, setCompanyMfaPolicy } = await setup("T166 Viewer");
    const viewer = await h.createTenant({ name: "T166 Viewer Member" });
    await h.sql("INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'viewer')", [
      companyId,
      viewer.user.id,
    ]);
    await setCompanyMfaPolicy(companyId, "owners_admins", owner.user.id);
    const read = await viewer.as.get(`/api/companies/${companyId}/accounts`);
    expect(read.body?.code, read.text).not.toBe("MFA_ENROLLMENT_REQUIRED");
    expect(read.status, read.text).toBe(200);
  });
});
