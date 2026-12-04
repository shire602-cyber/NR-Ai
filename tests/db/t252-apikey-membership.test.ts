/**
 * T-252: an API key acts as its creator, so it must stop working when the creator is removed from
 * the company or demoted below the role that may create keys (`settings.company`).
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

const withKey = (key: string) => ({ token: null, headers: { Authorization: `ApiKey ${key}` } });

/** A second user who is an admin of `owner`'s company and creates a key there. */
async function memberWithKey(owner: Tenant) {
  const member = await h.createTenant({ name: "KeyMember" });
  await h.sql("INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'admin')", [
    owner.company.id,
    member.user.id,
  ]);
  const created = await member.as.post(`/api/companies/${owner.company.id}/api-keys`, {
    name: "Member key",
    scopes: ["read:accounts"],
  });
  expect(created.status, created.text).toBe(201);
  const key = created.body as { id: string; key: string };
  const [row] = await h.sql<{ id: string }>(
    "SELECT id FROM company_users WHERE company_id = $1 AND user_id = $2",
    [owner.company.id, member.user.id]
  );
  const works = await h.anon.get("/api/v1/accounts", withKey(key.key));
  expect(works.status, works.text).toBe(200);
  return { member, key, membershipId: row.id };
}

async function keyRow(id: string) {
  const [row] = await h.sql<{ is_active: boolean; revoked_at: Date | null }>(
    "SELECT is_active, revoked_at FROM api_keys WHERE id = $1",
    [id]
  );
  return row;
}

describe("T-252 API key follows its creator's membership", () => {
  it("(a) removing the creator revokes the key and the next request is 401", async () => {
    const owner = await h.createTenant();
    const { key, membershipId, member } = await memberWithKey(owner);

    const del = await owner.as.delete(`/api/companies/${owner.company.id}/team/${membershipId}`);
    expect(del.status, del.text).toBe(204);

    const res = await h.anon.get("/api/v1/accounts", withKey(key.key));
    expect(res.status).toBe(401);
    expect(res.body.code).toBe("API_KEY_INVALID");
    const row = await keyRow(key.id);
    expect(row.is_active).toBe(false);
    expect(row.revoked_at).not.toBeNull();
    const audit = await h.sql(
      "SELECT 1 FROM audit_logs WHERE action = 'api_key.revoke' AND resource_id = $1 AND company_id = $2",
      [key.id, owner.company.id]
    );
    expect(audit.length).toBe(1);
    expect(member.user.id).toBeTruthy();
  });

  it("(b) demoting the creator below the key-holder role revokes the key", async () => {
    const owner = await h.createTenant();
    const { key, membershipId } = await memberWithKey(owner);

    const put = await owner.as.put(`/api/companies/${owner.company.id}/team/${membershipId}`, {
      role: "bookkeeper",
    });
    expect(put.status, put.text).toBe(200);

    const res = await h.anon.get("/api/v1/accounts", withKey(key.key));
    expect(res.status).toBe(401);
    expect(res.body.code).toBe("API_KEY_INVALID");
    const row = await keyRow(key.id);
    expect(row.is_active).toBe(false);
    expect(row.revoked_at).not.toBeNull();
  });

  it("(c) a creator whose role still allows keys keeps working", async () => {
    const owner = await h.createTenant();
    const { key, membershipId } = await memberWithKey(owner);

    const put = await owner.as.put(`/api/companies/${owner.company.id}/team/${membershipId}`, {
      role: "owner",
    });
    expect(put.status, put.text).toBe(200);

    const res = await h.anon.get("/api/v1/accounts", withKey(key.key));
    expect(res.status, res.text).toBe(200);
    const row = await keyRow(key.id);
    expect(row.is_active).toBe(true);
    expect(row.revoked_at).toBeNull();
  });

  it("(d) deleting the membership row directly (no route) still gives 401 at auth", async () => {
    const owner = await h.createTenant();
    const { key, member } = await memberWithKey(owner);

    await h.sql("DELETE FROM company_users WHERE company_id = $1 AND user_id = $2", [
      owner.company.id,
      member.user.id,
    ]);

    const res = await h.anon.get("/api/v1/accounts", withKey(key.key));
    expect(res.status).toBe(401);
    expect(res.body.code).toBe("API_KEY_INVALID");
    expect((await keyRow(key.id)).revoked_at).not.toBeNull();
  });

  it("(d2) a direct SQL demotion gives 401 at auth", async () => {
    const owner = await h.createTenant();
    const { key, member } = await memberWithKey(owner);

    await h.sql("UPDATE company_users SET role = 'viewer' WHERE company_id = $1 AND user_id = $2", [
      owner.company.id,
      member.user.id,
    ]);

    const res = await h.anon.get("/api/v1/accounts", withKey(key.key));
    expect(res.status).toBe(401);
    expect((await keyRow(key.id)).revoked_at).not.toBeNull();
  });

  /** Insert a key row directly (the create route is not what these cases exercise). */
  async function insertKey(companyId: string, createdBy: string | null) {
    const { generateApiKey } = await import("../../server/middleware/api-key-auth");
    const k = generateApiKey();
    const [row] = await h.sql<{ id: string }>(
      `INSERT INTO api_keys (company_id, name, key_hash, key_prefix, scopes, created_by, is_active)
       VALUES ($1, 'Direct key', $2, $3, 'read:accounts', $4, true) RETURNING id`,
      [companyId, k.hash, k.prefix, createdBy]
    );
    return { id: row.id, key: k.raw };
  }

  const revokeAudits = async (keyId: string) =>
    (
      await h.sql("SELECT 1 FROM audit_logs WHERE action = 'api_key.revoke' AND resource_id = $1", [
        keyId,
      ])
    ).length;

  it("(e) an NR firm_admin with an assignment and no company_users row keeps a key, then loses it when unassigned", async () => {
    const staff = await h.createTenant({ name: "NrStaff", firmRole: "firm_admin" });
    const client = await h.createSecondTenant({ companyColumns: { company_type: "client" } });
    await h.sql(
      "INSERT INTO firm_staff_assignments (user_id, company_id, role) VALUES ($1, $2, 'accountant')",
      [staff.user.id, client.company.id]
    );
    expect(
      await h.sql("SELECT 1 FROM company_users WHERE company_id = $1 AND user_id = $2", [
        client.company.id,
        staff.user.id,
      ])
    ).toHaveLength(0);
    const key = await insertKey(client.company.id, staff.user.id);

    const ok = await h.anon.get("/api/v1/accounts", withKey(key.key));
    expect(ok.status, ok.text).toBe(200);
    expect((await keyRow(key.id)).revoked_at).toBeNull();

    await h.sql("DELETE FROM firm_staff_assignments WHERE user_id = $1 AND company_id = $2", [
      staff.user.id,
      client.company.id,
    ]);
    const res = await h.anon.get("/api/v1/accounts", withKey(key.key));
    expect(res.status).toBe(401);
    expect((await keyRow(key.id)).revoked_at).not.toBeNull();
  });

  it("(e2) an assignment row with firm_id set (NR firm) keeps the key, then loses it when unassigned", async () => {
    const NR_FIRM_ID = "00000000-0000-4000-8000-000000000001";
    const staff = await h.createTenant({ name: "NrStaff2", firmRole: "firm_admin" });
    const client = await h.createSecondTenant({ companyColumns: { company_type: "client" } });
    await h.sql(
      "INSERT INTO firm_staff_assignments (user_id, company_id, role, firm_id) VALUES ($1, $2, 'accountant', $3)",
      [staff.user.id, client.company.id, NR_FIRM_ID]
    );
    const [asg] = await h.sql<{ firm_id: string | null }>(
      "SELECT firm_id FROM firm_staff_assignments WHERE user_id = $1 AND company_id = $2",
      [staff.user.id, client.company.id]
    );
    expect(asg.firm_id).toBe(NR_FIRM_ID);
    const key = await insertKey(client.company.id, staff.user.id);

    expect((await h.anon.get("/api/v1/accounts", withKey(key.key))).status).toBe(200);
    expect((await keyRow(key.id)).revoked_at).toBeNull();

    await h.sql("DELETE FROM firm_staff_assignments WHERE user_id = $1 AND company_id = $2", [
      staff.user.id,
      client.company.id,
    ]);
    expect((await h.anon.get("/api/v1/accounts", withKey(key.key))).status).toBe(401);
    expect((await keyRow(key.id)).revoked_at).not.toBeNull();
  });

  it("(f) an NR firm_owner who also has a company_users row keeps the key when demoted to bookkeeper", async () => {
    const staff = await h.createTenant({ name: "NrOwner", firmRole: "firm_owner" });
    const client = await h.createSecondTenant({ companyColumns: { company_type: "client" } });
    const [m] = await h.sql<{ id: string }>(
      "INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'admin') RETURNING id",
      [client.company.id, staff.user.id]
    );
    const key = await insertKey(client.company.id, staff.user.id);
    expect((await h.anon.get("/api/v1/accounts", withKey(key.key))).status).toBe(200);

    const put = await client.as.put(`/api/companies/${client.company.id}/team/${m.id}`, {
      role: "bookkeeper",
    });
    expect(put.status, put.text).toBe(200);

    const res = await h.anon.get("/api/v1/accounts", withKey(key.key));
    expect(res.status, res.text).toBe(200);
    expect((await keyRow(key.id)).revoked_at).toBeNull();
  });

  it("(g) a dead key presented twice writes exactly one api_key.revoke audit row", async () => {
    const owner = await h.createTenant();
    const { key, member } = await memberWithKey(owner);
    await h.sql("DELETE FROM company_users WHERE company_id = $1 AND user_id = $2", [
      owner.company.id,
      member.user.id,
    ]);
    expect((await h.anon.get("/api/v1/accounts", withKey(key.key))).status).toBe(401);
    expect((await h.anon.get("/api/v1/accounts", withKey(key.key))).status).toBe(401);
    expect(await revokeAudits(key.id)).toBe(1);
  });

  it("(h) a key with no creator is refused and marked revoked with an audit row", async () => {
    const owner = await h.createTenant();
    const key = await insertKey(owner.company.id, null);
    const res = await h.anon.get("/api/v1/accounts", withKey(key.key));
    expect(res.status).toBe(401);
    expect(res.body.code).toBe("API_KEY_INVALID");
    expect((await keyRow(key.id)).revoked_at).not.toBeNull();
    expect(await revokeAudits(key.id)).toBe(1);
  });
});
