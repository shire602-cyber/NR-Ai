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

/** Dismiss the row right after the generateObligations snapshot SELECT returns. */
async function dismissAfterSnapshot(t: Tenant, id: string) {
  const { pool } = await import("../../server/db");
  const realQuery = pool.query.bind(pool) as (...a: any[]) => Promise<any>;
  const state = { dismissed: false };
  vi.spyOn(pool, "query").mockImplementation((async (...args: any[]) => {
    const result = await realQuery(...args);
    const text = typeof args[0] === "string" ? args[0] : "";
    if (!state.dismissed && text.includes("SELECT obligation_key, status, period_start::text")) {
      state.dismissed = true;
      await h.sql(
        `UPDATE compliance_calendar SET status = 'dismissed' WHERE company_id = $1 AND id = $2`,
        [t.company.id, id]
      );
    }
    return result;
  }) as any);
  return state;
}

async function generateNow(t: Tenant) {
  const { generateObligations } =
    await import("../../server/services/compliance-obligations.service");
  await generateObligations(t.company.id, 2026, new Date("2026-07-05T08:00:00Z"));
  vi.restoreAllMocks();
}

async function seed(t: Tenant) {
  const gen = await t.as.post(`${cal(t)}/generate`, { year: 2026 });
  expect(gen.status, gen.text).toBe(200);
  const { flushObligationRefreshes } =
    await import("../../server/routes/compliance-obligation-refresh");
  await flushObligationRefreshes();
}

async function dropAudits(t: Tenant) {
  return h.sql(
    `SELECT resource_id, details FROM audit_logs WHERE company_id = $1 AND action = 'compliance_obligation.dismissal_dropped'`,
    [t.company.id]
  );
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
    await seed(t);
    const start = await row(t);
    expect(start.status).toBe("overdue");
    const auditsBefore = await auditCount(t);

    const state = await dismissAfterSnapshot(t, start.id);
    await generateNow(t);

    expect(state.dismissed).toBe(true);
    const after = await row(t);
    expect(after.status).toBe("dismissed");
    expect(after.completed_at).toBeNull();
    expect(await auditCount(t)).toBe(auditsBefore);
    expect(await dropAudits(t)).toHaveLength(0);
  });

  it("with a period change, the mid-run dismissal is dropped and audited", async () => {
    restore = freezeTime("2026-07-05T08:00:00Z");
    const t = await h.createTenant({ companyColumns: cols });
    await seed(t);
    const start = await row(t);
    expect(start.status).toBe("overdue");
    // Quarterly -> Monthly: vat:2026-03-31 now covers March only. The snapshot sees an
    // un-dismissed row, so the fast path runs; the dismissal then lands on the old range.
    await h.sql(`UPDATE companies SET vat_filing_frequency = 'Monthly' WHERE id = $1`, [
      t.company.id,
    ]);

    const state = await dismissAfterSnapshot(t, start.id);
    await generateNow(t);

    expect(state.dismissed).toBe(true);
    const rows = await h.sql(
      `SELECT status, period_start::text AS period_start, period_end::text AS period_end
         FROM compliance_calendar WHERE company_id = $1 AND obligation_key = $2`,
      [t.company.id, KEY]
    );
    expect(rows[0]).toMatchObject({
      status: "overdue",
      period_start: "2026-03-01",
      period_end: "2026-03-31",
    });
    const audits = await dropAudits(t);
    expect(audits).toHaveLength(1);
    const d = JSON.parse((audits[0] as { details: string }).details);
    expect(d.before).toEqual({
      status: "dismissed",
      periodStart: "2026-01-01",
      periodEnd: "2026-03-31",
    });
    expect(d.after.status).toBe("overdue");
    expect(d.after.periodStart).toBe("2026-03-01");
    expect((audits[0] as { resource_id: string }).resource_id).toBe(start.id);
  });

  it("a completed spec still wins over a mid-run dismissal", async () => {
    restore = freezeTime("2026-07-05T08:00:00Z");
    const t = await h.createTenant({ companyColumns: cols });
    await seed(t);
    const start = await row(t);
    expect(start.status).toBe("overdue");
    // The Q1 return gets filed after the first generation.
    await h.sql(
      `INSERT INTO vat_returns
         (company_id, period_start, period_end, due_date, status, fta_reference_number,
          box12_total_due_tax, created_by, vat_stagger)
       VALUES ($1, '2026-01-01T00:00:00.000Z', '2026-03-31T23:59:59.999Z', '2026-04-28', 'filed',
               'ET-REF', 10, $2, 'quarterly')`,
      [t.company.id, t.user.id]
    );

    const state = await dismissAfterSnapshot(t, start.id);
    await generateNow(t);

    expect(state.dismissed).toBe(true);
    const after = await row(t);
    expect(after.status).toBe("completed");
    expect(after.completed_at).not.toBeNull();
  });
});
