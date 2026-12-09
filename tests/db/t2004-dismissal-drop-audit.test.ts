/**
 * T-2004: when compliance-calendar regeneration drops a "filed elsewhere" dismissal because the
 * obligation's period range changed (T-1001 rule, statusForRegeneration), a system-actor audit row
 * records why. One row per dropped dismissal (the status flip), none on a regeneration that keeps
 * the range, none from the read-only live overlay.
 */
import { afterEach, describe, expect, it } from "vitest";
import { freezeTime, useHarness, type Tenant } from "./harness";

const h = useHarness();
let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

const ACTION = "compliance_obligation.dismissal_dropped";
const cols = {
  trn_vat_number: "100000000000003",
  vat_filing_frequency: "Quarterly",
  vat_period_start_month: 1,
  created_at: "2025-01-01T00:00:00Z",
};
const cal = (t: Tenant) => `/api/companies/${t.company.id}/compliance-calendar`;

type Row = Record<string, any>;

async function regen(t: Tenant) {
  for (const year of [2026, 2027]) {
    const r = await t.as.post(`${cal(t)}/generate`, { year });
    expect(r.status, r.text).toBe(200);
  }
}

/** Writes queue a background calendar refresh; let it finish so it cannot race direct edits. */
async function settle() {
  const { flushObligationRefreshes } =
    await import("../../server/routes/compliance-obligation-refresh");
  await flushObligationRefreshes();
}

async function dismiss(t: Tenant, key: string) {
  const list = await t.as.get(`${cal(t)}?from=2025-01-01&to=2027-12-31`);
  expect(list.status, list.text).toBe(200);
  const row = (list.body as Row[]).find((r) => r.obligationKey === key);
  expect(row, key).toBeDefined();
  const r = await t.as.patch(`${cal(t)}/${row!.id}`, {
    status: "dismissed",
    note: "Filed outside Ticked before onboarding",
  });
  expect(r.status, r.text).toBe(200);
}

async function stored(t: Tenant, key: string): Promise<Row | undefined> {
  const rows = await h.sql(
    `SELECT id, status, period_start::text AS period_start, period_end::text AS period_end
       FROM compliance_calendar WHERE company_id = $1 AND obligation_key = $2`,
    [t.company.id, key]
  );
  return rows[0] as Row | undefined;
}

async function audits(t: Tenant): Promise<Row[]> {
  return (await h.sql(
    `SELECT user_id, action, resource_type, resource_id, details FROM audit_logs
      WHERE company_id = $1 AND action = $2 ORDER BY created_at`,
    [t.company.id, ACTION]
  )) as Row[];
}

describe("T-2004 audit when regeneration drops a dismissal", () => {
  it("VAT: a frequency change drops the dismissal and audits it once", async () => {
    restore = freezeTime("2026-07-05T08:00:00Z");
    const t = await h.createTenant({ companyColumns: cols });
    await regen(t);
    await dismiss(t, "vat:2026-03-31");
    await settle();
    const before = await stored(t, "vat:2026-03-31");
    expect(before?.status).toBe("dismissed");
    expect(before?.period_start).toBe("2026-01-01");
    expect(before?.period_end).toBe("2026-03-31");

    // A regeneration that keeps the range keeps the dismissal and writes no audit row.
    await regen(t);
    expect((await stored(t, "vat:2026-03-31"))?.status).toBe("dismissed");
    expect(await audits(t)).toHaveLength(0);

    // Quarterly -> Monthly: vat:2026-03-31 becomes March only, so the dismissal is dropped.
    await h.sql(`UPDATE companies SET vat_filing_frequency = 'Monthly' WHERE id = $1`, [
      t.company.id,
    ]);
    await regen(t);
    const after = await stored(t, "vat:2026-03-31");
    expect(after?.status).toBe("overdue");
    expect(after?.period_start).toBe("2026-03-01");
    expect(after?.period_end).toBe("2026-03-31");

    const rows = await audits(t);
    expect(rows).toHaveLength(1);
    const a = rows[0];
    expect(a.user_id).toBeNull();
    expect(a.resource_type).toBe("compliance_calendar");
    expect(a.resource_id).toBe(before!.id);
    const d = JSON.parse(a.details);
    expect(d.companyId).toBe(t.company.id);
    expect(d.obligationKey).toBe("vat:2026-03-31");
    expect(d.droppedBy).toBe("system_regeneration");
    expect(d.before).toEqual({
      status: "dismissed",
      periodStart: "2026-01-01",
      periodEnd: "2026-03-31",
    });
    expect(d.after).toEqual({
      status: "overdue",
      periodStart: "2026-03-01",
      periodEnd: "2026-03-31",
    });

    // The status has flipped: a second regeneration adds nothing.
    await regen(t);
    expect(await audits(t)).toHaveLength(1);
  });

  it("VAT: the read-only live overlay never writes an audit row", async () => {
    restore = freezeTime("2026-07-05T08:00:00Z");
    const t = await h.createTenant({ companyColumns: cols });
    await regen(t);
    await dismiss(t, "vat:2026-03-31");
    await settle();
    await h.sql(`UPDATE companies SET vat_filing_frequency = 'Monthly' WHERE id = $1`, [
      t.company.id,
    ]);
    const live = await t.as.get(`${cal(t)}?from=2026-01-01&to=2026-12-31`);
    expect(live.status, live.text).toBe(200);
    expect(await audits(t)).toHaveLength(0);
    // Stored row untouched by the read.
    expect((await stored(t, "vat:2026-03-31"))?.status).toBe("dismissed");
  });

  it("two regenerations racing on the same dropped dismissal audit it once", async () => {
    restore = freezeTime("2026-07-05T08:00:00Z");
    const t = await h.createTenant({ companyColumns: cols });
    await regen(t);
    await dismiss(t, "vat:2026-03-31");
    await settle();
    await h.sql(`UPDATE companies SET vat_filing_frequency = 'Monthly' WHERE id = $1`, [
      t.company.id,
    ]);
    const rs = await Promise.all([
      t.as.post(`${cal(t)}/generate`, { year: 2026 }),
      t.as.post(`${cal(t)}/generate`, { year: 2026 }),
    ]);
    for (const r of rs) expect(r.status, r.text).toBe(200);
    expect(await audits(t)).toHaveLength(1);
  });

  it("CT: a fiscal-year change is a different key, so the dismissal is not dropped and nothing is audited", async () => {
    restore = freezeTime("2026-07-05T08:00:00Z");
    const t = await h.createTenant({ companyColumns: cols });
    await regen(t);
    // FY 2025 (Jan-Dec) return is due 2026-09-30.
    await dismiss(t, "ct:2025-12-31");
    await settle();
    expect((await stored(t, "ct:2025-12-31"))?.status).toBe("dismissed");

    await h.sql(`UPDATE companies SET fiscal_year_start_month = 4 WHERE id = $1`, [t.company.id]);
    await regen(t);
    // A CT period of one key has one fixed 12-month range, so only the key moves: the old row is
    // kept as history with its dismissal intact and the new year-end gets its own row.
    const old = await stored(t, "ct:2025-12-31");
    expect(old?.status).toBe("dismissed");
    expect(old?.period_start).toBe("2025-01-01");
    expect(old?.period_end).toBe("2025-12-31");
    expect(await stored(t, "ct:2026-03-31")).toBeDefined();
    expect(await audits(t)).toHaveLength(0);
  });
});
