/**
 * T-113: the report output routes (statements, changes-in-equity, executive-summary, share-pack,
 * FAF and the report-delivery run artifacts) were gated only by requirePermission("reports.read"),
 * which lets platform admins and every NR firm role through. An NR firm_admin not assigned to the
 * company, and a platform admin with no membership, could read any company's books. These routes
 * now answer 404 (identical to a missing company) unless storage.hasCompanyAccess allows the caller.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const SUB = "owner-weekly-executive-delivery";
const RANGE = "from=2026-01-01&to=2026-12-31";

async function createClient(owner: Tenant, name: string) {
  const r = await owner.as.post("/api/firm/clients", { name });
  expect(r.status, r.text).toBe(201);
  return r.body as { id: string };
}

function paths(companyId: string, runId: string, artifactId: string) {
  const c = `/api/companies/${companyId}`;
  return [
    `${c}/reports/statements/profit-loss?${RANGE}&format=json`,
    `${c}/reports/changes-in-equity?${RANGE}`,
    `${c}/reports/executive-summary?${RANGE}`,
    `${c}/reports/share-pack?${RANGE}`,
    `${c}/reports/faf?${RANGE}&format=json`,
    // T-131: these two had an inline 403 for a bypass user on a foreign company.
    `${c}/reports/balance-summaries`,
    `${c}/report-delivery/subscriptions`,
    `${c}/report-delivery/runs`,
    `${c}/report-delivery/scheduler-health`,
    `${c}/report-delivery/preferences`,
    `${c}/report-delivery/runs/${runId}/artifacts`,
    `${c}/report-delivery/runs/${runId}/artifacts/${artifactId}`,
  ];
}

describe("T-113 report output routes are scoped to the caller's company access", () => {
  it("404s unassigned firm_admin and platform admin, refuses non-members; allows assigned staff and members", async () => {
    const { setEmailTransportOverride } = await import("../../server/outbox");
    setEmailTransportOverride({
      name: "test",
      send: (async () => ({ providerMessageId: "t113" })) as never,
    });
    try {
      const owner = await h.createTenant({ name: "T113Owner", firmRole: "firm_owner" });
      const client = await createClient(owner, "T113 Client LLC");
      const queued = await owner.as.post(
        `/api/companies/${client.id}/report-delivery/subscriptions/${SUB}/queue`,
        {}
      );
      expect(queued.status, queued.text).toBe(201);
      const runId = queued.body.run.id as string;
      const [art] = await h.sql<{ id: string }>(
        `SELECT id FROM company_report_delivery_artifacts WHERE run_id = $1 LIMIT 1`,
        [runId]
      );
      expect(art, "run has an artifact").toBeTruthy();

      const adminUnassigned = await h.createTenant({ name: "T113Fa", firmRole: "firm_admin" });
      const platformAdmin = await h.createTenant({ name: "T113Pa", isAdmin: true });
      const stranger = await h.createTenant({ name: "T113Stranger" });
      const viewer = await h.createTenant({ name: "T113Viewer" });
      await h.sql(
        "INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'viewer')",
        [client.id, viewer.user.id]
      );
      const adminAssigned = await h.createTenant({ name: "T113Fa2", firmRole: "firm_admin" });
      const assign = await owner.as.post(`/api/firm/clients/${client.id}/assign-staff`, {
        staffUserId: adminAssigned.user.id,
        action: "assign",
      });
      expect(assign.status, assign.text).toBe(200);
      // Client creation and staff assignment may grant a company_users row. Neither the firm_owner
      // nor the assigned firm_admin may be a company member here: they must pass only through the
      // firm-scope branch of hasCompanyAccess, which is what this test pins. Drop any such row,
      // then assert it is gone.
      for (const [label, u] of [
        ["firm_owner", owner],
        ["assigned firm_admin", adminAssigned],
      ] as const) {
        await h.sql("DELETE FROM company_users WHERE company_id = $1 AND user_id = $2", [
          client.id,
          u.user.id,
        ]);
        const rows = await h.sql(
          "SELECT 1 FROM company_users WHERE company_id = $1 AND user_id = $2",
          [client.id, u.user.id]
        );
        expect(rows, `${label} has no company_users row`).toHaveLength(0);
      }

      const real = paths(client.id, runId, art.id);
      for (const [label, user] of [
        ["unassigned firm_admin", adminUnassigned],
        ["platform admin without membership", platformAdmin],
      ] as const) {
        for (const p of real) {
          const r = await user.as.get(p);
          expect(r.status, `${label} ${p}: ${r.text}`).toBe(404);
          expect(r.text).not.toContain(client.id);
        }
      }
      // A regular non-member is answered 404 "Company not found" by the global company policy
      // (T-156, same as a missing company) before these routes run; never 200.
      for (const p of real) {
        const r = await stranger.as.get(p);
        expect(r.status, `stranger ${p}`).toBe(404);
        expect(r.body.message).toBe("Company not found");
        expect(r.body.details?.permissions).toBeUndefined();
      }
      // A missing company answers identically to a foreign one.
      const missingPaths = paths(randomUUID(), runId, art.id);
      for (let i = 0; i < real.length; i++) {
        const foreign = await adminUnassigned.as.get(real[i]);
        const missing = await adminUnassigned.as.get(missingPaths[i]);
        expect(missing.status).toBe(404);
        expect({ ...missing.body, requestId: undefined }).toEqual({
          ...foreign.body,
          requestId: undefined,
        });
      }

      for (const [label, user] of [
        ["assigned firm_admin", adminAssigned],
        ["viewer member", viewer],
        ["firm_owner", owner],
      ] as const) {
        for (const p of real) {
          const r = await user.as.get(p);
          expect(r.status, `${label} ${p}: ${r.text.slice(0, 200)}`).toBe(200);
        }
      }
    } finally {
      setEmailTransportOverride(null);
    }
  });
});
