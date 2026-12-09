/**
 * T-2014: generateObligations decides each row's status from a snapshot SELECT. A dismissal made
 * between that SELECT and the upsert must survive (the upsert never overwrites 'dismissed' unless
 * the T-2004 period-range drop rule fires under the row lock) and must write no audit row.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { freezeTime, useHarness, type Tenant } from "./harness";

const h = useHarness();
let restore: (() => void) | null = null;
afterEach(() => {
  vi.restoreAllMocks();
  restore?.();
  restore = null;
});

const KEY = "vat:2026-03-31";
const cols = {
  trn_vat_number: "100000000000003",
  vat_filing_frequency: "Quarterly",
  vat_period_start_month: 1,
  created_at: "2025-01-01T00:00:00Z",
};
const cal = (t: Tenant) => `/api/companies/${t.company.id}/compliance-calendar`;

async function row(t: Tenant) {
  const rows = await h.sql(
    `SELECT id, status, completed_at FROM compliance_calendar
      WHERE company_id = $1 AND obligation_key = $2`,
    [t.company.id, KEY]
  );
  return rows[0] as { id: string; status: string; completed_at: string | null };
}

async function auditCount(t: Tenant) {
  const rows = await h.sql(`SELECT count(*)::int AS n FROM audit_logs WHERE company_id = $1`, [
    t.company.id,
  ]);
  const before = (rows[0] as { n: number }).n;
  return before;
}

describe("T-2014 dismissal made between the snapshot and the upsert", () => {
  it("is not overwritten by the generateObligations fast path", async () => {
    restore = freezeTime("2026-07-05T08:00:00Z");
    const t = await h.createTenant({ companyColumns: cols });
    const gen = await t.as.post(`${cal(t)}/generate`, { year: 2026 });
    expect(gen.status, gen.text).toBe(200);
    const { flushObligationRefreshes } =
      await import("../../server/routes/compliance-obligation-refresh");
    await flushObligationRefreshes();
    const start = await row(t);
    expect(start.status).toBe("overdue");

    const { pool } = await import("../../server/db");
    const { generateObligations } =
      await import("../../server/services/compliance-obligations.service");
    const auditsBefore = await auditCount(t);

    // Dismiss the row right after the snapshot SELECT returns, before any upsert runs.
    const realQuery = pool.query.bind(pool) as (...a: any[]) => Promise<any>;
    let dismissed = false;
    vi.spyOn(pool, "query").mockImplementation((async (...args: any[]) => {
      const result = await realQuery(...args);
      const text = typeof args[0] === "string" ? args[0] : "";
      if (!dismissed && text.includes("SELECT obligation_key, status, period_start::text")) {
        dismissed = true;
        await h.sql(
          `UPDATE compliance_calendar SET status = 'dismissed' WHERE company_id = $1 AND id = $2`,
          [t.company.id, start.id]
        );
      }
      return result;
    }) as any);

    await generateObligations(t.company.id, 2026, new Date("2026-07-05T08:00:00Z"));
    vi.restoreAllMocks();

    expect(dismissed).toBe(true);
    const after = await row(t);
    expect(after.status).toBe("dismissed");
    expect(after.completed_at).toBeNull();
    expect(await auditCount(t)).toBe(auditsBefore);
    const dropped = await h.sql(
      `SELECT 1 FROM audit_logs WHERE company_id = $1 AND action = 'compliance_obligation.dismissal_dropped'`,
      [t.company.id]
    );
    expect(dropped).toHaveLength(0);
  });
});
