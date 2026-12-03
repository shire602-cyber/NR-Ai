/**
 * T-372 growth opportunity tenancy:
 *  - ownerUserId must be on the caller's firm roster (404 ASSIGNEE_NOT_FOUND, row unchanged);
 *  - an opportunity of a client outside the caller's scope is a 404, never a 403.
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

process.env.FIRM_SELF_SIGNUP = "true";

const h = useHarness();

async function insertOpportunity(companyId: string, key: string): Promise<string> {
  const [row] = await h.sql<{ id: string }>(
    `INSERT INTO firm_growth_opportunities
       (company_id, source_key, opportunity_type, source_signal, title, reason)
     VALUES ($1, $2, 'cleanup', 'test', 'T372 opportunity', 'test') RETURNING id`,
    [companyId, key]
  );
  return row.id;
}

async function ownerOf(id: string): Promise<string | null> {
  const [row] = await h.sql<{ owner_user_id: string | null }>(
    `SELECT owner_user_id FROM firm_growth_opportunities WHERE id = $1`,
    [id]
  );
  return row.owner_user_id;
}

describe("T-372 growth opportunity owner and scope", () => {
  it("rejects a non-roster or foreign owner with 404 and accepts a roster member", async () => {
    const owner = await h.createTenant({ name: "T372 owner", firmRole: "firm_owner" });
    const staff = await h.createTenant({ name: "T372 staff" });
    await h.sql(`UPDATE users SET firm_role = 'firm_admin' WHERE id = $1`, [staff.user.id]);
    const stranger = await h.createTenant({ name: "T372 stranger" });
    const created = await owner.as.post("/api/firm/clients", {
      name: `T372 Client ${Math.random().toString(36).slice(2, 8)} LLC`,
    });
    expect(created.status, created.text).toBe(201);
    const oppId = await insertOpportunity(created.body.id, `t372-${Date.now()}-a`);
    const url = `/api/firm/growth-opportunities/${oppId}`;

    for (const ownerUserId of [stranger.user.id, "00000000-0000-4000-8000-000000000000"]) {
      const res = await owner.as.patch(url, { ownerUserId });
      expect(res.status, res.text).toBe(404);
      expect(res.body.code).toBe("ASSIGNEE_NOT_FOUND");
      expect(await ownerOf(oppId)).toBeNull();
    }

    const ok = await owner.as.patch(url, { ownerUserId: staff.user.id });
    expect(ok.status, ok.text).toBe(200);
    expect(await ownerOf(oppId)).toBe(staff.user.id);

    const cleared = await owner.as.patch(url, { ownerUserId: null });
    expect(cleared.status, cleared.text).toBe(200);
    expect(await ownerOf(oppId)).toBeNull();
  });

  it("answers 404, not 403, for an opportunity of a client outside the caller's scope", async () => {
    const owner = await h.createTenant({ name: "T372 owner2", firmRole: "firm_owner" });
    const other = await h.createTenant({ name: "T372 other tenant" });
    const oppId = await insertOpportunity(other.company.id, `t372-${Date.now()}-b`);

    const res = await owner.as.patch(`/api/firm/growth-opportunities/${oppId}`, {
      status: "dismissed",
    });
    expect(res.status, res.text).toBe(404);
    const [row] = await h.sql<{ status: string }>(
      `SELECT status FROM firm_growth_opportunities WHERE id = $1`,
      [oppId]
    );
    expect(row.status).toBe("open");
  });
});
