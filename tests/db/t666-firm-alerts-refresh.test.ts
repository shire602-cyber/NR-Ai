/**
 * T-666: refreshFirmAlerts updates the message, severity and metadata of an existing unresolved
 * alert in place (same id, no duplicate) and never reopens a resolved alert.
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

async function addReqs(companyId: string, n: number) {
  for (let i = 0; i < n; i++) {
    await h.sql(
      `INSERT INTO document_requirements (company_id, document_type, due_date, status)
       VALUES ($1, 'bank_statement', now(), 'pending')`,
      [companyId]
    );
  }
}

async function alertRows(firmId: string, companyId: string) {
  const r: any = await h.sql(
    `SELECT id, severity, message, metadata, is_read, resolved_at FROM firm_alerts
      WHERE firm_id = $1 AND company_id = $2 AND alert_type = 'document_missing' ORDER BY created_at`,
    [firmId, companyId]
  );
  return (Array.isArray(r) ? r : r.rows) as Array<Record<string, any>>;
}

describe("T-666 refreshFirmAlerts upsert", () => {
  it("refreshes message/severity/metadata on the same row, no duplicate, no reopen", async () => {
    const owner = await h.createTenant({ name: "T666 Firm", firmRole: "firm_owner" });
    const created = await owner.as.post("/api/firm/clients", {
      name: "T666 Client",
      trnVatNumber: "100000000000003",
    });
    expect(created.status, created.text).toBe(201);
    const companyId = created.body.id as string;
    const firmId = owner.user.id as string;

    const { buildClientSnapshots, generateAlertsForClient, refreshFirmAlerts } =
      await import("../../server/services/firm-command-center.service");
    const refresh = async () => {
      const snaps = await buildClientSnapshots([companyId]);
      const cands = snaps
        .flatMap((s) => generateAlertsForClient(s))
        .filter((c) => c.alertType === "document_missing");
      return refreshFirmAlerts(firmId, cands);
    };

    await addReqs(companyId, 2);
    const first = await refresh();
    expect(first.created).toHaveLength(1);
    const [row1] = await alertRows(firmId, companyId);
    expect(row1.severity).toBe("info");
    expect(row1.message).toContain("2 document(s) missing");

    await h.sql(`UPDATE firm_alerts SET is_read = true WHERE id = $1`, [row1.id]);
    await addReqs(companyId, 4);
    const second = await refresh();
    expect(second.created).toHaveLength(0);
    const rows = await alertRows(firmId, companyId);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(row1.id);
    expect(rows[0].severity).toBe("warning");
    expect(rows[0].message).toContain("6 document(s) missing");
    expect(JSON.parse(rows[0].metadata)).toEqual({ missingCount: 6 });
    expect(rows[0].is_read).toBe(true);
    expect(rows[0].resolved_at).toBeNull();

    // A resolved alert is not reopened or edited; a new unresolved row is created instead.
    await h.sql(`UPDATE firm_alerts SET resolved_at = now() WHERE id = $1`, [row1.id]);
    await addReqs(companyId, 1);
    const third = await refresh();
    expect(third.created).toHaveLength(1);
    const after = await alertRows(firmId, companyId);
    expect(after).toHaveLength(2);
    const old = after.find((r) => r.id === row1.id)!;
    expect(old.resolved_at).not.toBeNull();
    expect(old.message).toContain("6 document(s) missing");
  });
});
