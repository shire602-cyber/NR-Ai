/**
 * T-174: GET and POST /api/companies/:companyId/najma-handoff had no company check in the handler.
 * The central policy lets platform admins and every NR firm role through, so an unassigned firm_admin
 * could read and write another company's handoff feedback. The routes now use requireCompanyScope:
 * a company the caller cannot reach answers 404; members and assigned firm staff still work.
 * Platform admins without a membership get 404 too (same as every other requireCompanyScope route).
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

describe("T-174 najma-handoff is scoped to the caller's company access", () => {
  it("404s strangers, unassigned firm_admin and non-member platform admin; members and assigned staff pass", async () => {
    const owner = await h.createTenant({ name: "T174Owner", firmRole: "firm_owner" });
    const created = await owner.as.post("/api/firm/clients", { name: "T174 Client LLC" });
    expect(created.status, created.text).toBe(201);
    const clientId = created.body.id as string;

    const unassigned = await h.createTenant({ name: "T174Fa", firmRole: "firm_admin" });
    const platformAdmin = await h.createTenant({ name: "T174Pa", isAdmin: true });
    const stranger = await h.createTenant({ name: "T174Stranger" });
    const member = await h.createTenant({ name: "T174Member" });
    await h.sql("INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'viewer')", [
      clientId,
      member.user.id,
    ]);
    const assigned = await h.createTenant({ name: "T174Fa2", firmRole: "firm_admin" });
    const assign = await owner.as.post(`/api/firm/clients/${clientId}/assign-staff`, {
      staffUserId: assigned.user.id,
      action: "assign",
    });
    expect(assign.status, assign.text).toBe(200);
    // Assigned staff must pass through the firm-scope branch, not a membership row.
    await h.sql("DELETE FROM company_users WHERE company_id = $1 AND user_id = $2", [
      clientId,
      assigned.user.id,
    ]);

    const count = async () =>
      (
        await h.sql(
          `SELECT 1 FROM user_feedback WHERE company_id = $1 AND category = 'najma_handoff'`,
          [clientId]
        )
      ).length;
    const url = `/api/companies/${clientId}/najma-handoff`;
    const body = { topic: "vat201", period: "2026-Q1", note: "T174 help" };

    for (const [label, user] of [
      ["stranger", stranger],
      ["unassigned firm_admin", unassigned],
      ["platform admin without membership", platformAdmin],
    ] as const) {
      const g = await user.as.get(url);
      expect(g.status, `${label} GET: ${g.text}`).toBe(404);
      const p = await user.as.post(url, body);
      expect(p.status, `${label} POST: ${p.text}`).toBe(404);
      expect(await count(), `${label} wrote nothing`).toBe(0);
    }

    // Members (even a viewer: reports.read) and assigned firm staff still work.
    let expected = 0;
    for (const [label, user] of [
      ["viewer member", member],
      ["assigned firm_admin", assigned],
    ] as const) {
      const p = await user.as.post(url, body);
      expect(p.status, `${label} POST: ${p.text}`).toBe(201);
      expected += 1;
      const g = await user.as.get(url);
      expect(g.status, `${label} GET: ${g.text}`).toBe(200);
      expect(g.body.items).toHaveLength(expected);
    }
    expect(await count()).toBe(expected);
  });
});
