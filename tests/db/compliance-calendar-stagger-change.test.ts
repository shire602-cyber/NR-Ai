/**
 * Follow-up to #283: when the VAT stagger changes (a company becomes a grouped NR client, or the
 * user edits the start month), regeneration removes only untouched stale rows. A row the user
 * marked not applicable or completed is kept as history, with its status untouched, but is no
 * longer a live obligation (calendar, upcoming, reminders, forecast, firm overdue counts) until the
 * stagger produces its key again. A row nobody acted on is deleted, even one that already sent a
 * reminder (a fresh row replaces it on flip back). Also: /api/deadlines skips a period whose
 * return is already filed.
 */
import { afterEach, describe, expect, it } from "vitest";
import { freezeTime, useHarness, type Tenant } from "./harness";

const h = useHarness();
let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

// NR group 2 (Feb / May / Aug / Nov) client name from the firm's VAT group list.
const GROUP_2_CLIENT = "Noble Gate General Trading";
const cols = {
  trn_vat_number: "100000000000003",
  vat_filing_frequency: "Quarterly",
  vat_period_start_month: 1,
  created_at: "2025-01-01T00:00:00Z",
};
const cal = (t: Tenant) => `/api/companies/${t.company.id}/compliance-calendar`;

type Row = Record<string, any>;

/**
 * Regenerate the way ensureGenerated does (current and next year). A period due in January falls
 * in the next year's window, so a generate for one year alone never sweeps it.
 */
async function regen(t: Tenant) {
  for (const year of [2026, 2027]) {
    const r = await t.as.post(`${cal(t)}/generate`, { year });
    expect(r.status, r.text).toBe(200);
  }
}

/**
 * Writes queue a background calendar refresh (company-settings observer). Let it finish so it
 * cannot race the test's direct edits; otherwise PGlite and Postgres order the two differently.
 */
async function settle() {
  const { flushObligationRefreshes } =
    await import("../../server/routes/compliance-obligation-refresh");
  await flushObligationRefreshes();
}

async function liveVat(t: Tenant): Promise<Row[]> {
  const r = await t.as.get(`${cal(t)}?from=2026-01-01&to=2027-12-31`);
  expect(r.status, r.text).toBe(200);
  return (r.body as Row[]).filter((x) => x.obligationType === "vat_return");
}
async function stored(t: Tenant, key: string): Promise<Row | undefined> {
  const rows = await h.sql(
    `SELECT id, status, reminders_sent FROM compliance_calendar WHERE company_id = $1 AND obligation_key = $2`,
    [t.company.id, key]
  );
  return rows[0] as Row | undefined;
}
async function setRow(t: Tenant, key: string, column: "status" | "reminders_sent", value: string) {
  await h.sql(
    `UPDATE compliance_calendar SET ${column} = $3 WHERE company_id = $1 AND obligation_key = $2`,
    [t.company.id, key, value]
  );
}

const STALE_KEYS = ["vat:2026-03-31", "vat:2026-06-30", "vat:2026-09-30", "vat:2026-12-31"];

/** A quarterly company (Mar/Jun/Sep/Dec): one period dismissed, one filed, one already reminded. */
async function seedStaggerOne(t: Tenant) {
  const gen = await t.as.post(`${cal(t)}/generate`, { year: 2026 });
  expect(gen.status, gen.text).toBe(200);
  const row = (await liveVat(t)).find((r) => r.obligationKey === "vat:2026-03-31")!;
  const dis = await t.as.patch(`${cal(t)}/${row.id}`, {
    status: "dismissed",
    note: "Filed outside Muhasib before onboarding",
  });
  expect(dis.status, dis.text).toBe(200);
  const g = await t.as.post(`/api/companies/${t.company.id}/vat-returns/generate`, {
    periodStart: "2026-04-01",
    periodEnd: "2026-06-30",
  });
  expect(g.status, g.text).toBe(201);
  const sub = await t.as.post(`/api/vat-returns/${g.body.id}/submit`, {
    ftaReferenceNumber: "FTA-1",
  });
  expect(sub.status, sub.text).toBe(200);
  await settle();
  await regen(t);
  await setRow(t, "vat:2026-09-30", "reminders_sent", "30");
  expect((await stored(t, "vat:2026-03-31"))?.status).toBe("dismissed");
  expect((await stored(t, "vat:2026-06-30"))?.status).toBe("completed");
  expect(await stored(t, "vat:2026-12-31")).toBeDefined();
}

async function expectKeptButNotLive(t: Tenant) {
  // Rows a user acted on survive with their status and are not live obligations...
  expect((await stored(t, "vat:2026-03-31"))?.status).toBe("dismissed");
  expect((await stored(t, "vat:2026-06-30"))?.status).toBe("completed");
  const listed = (await liveVat(t)).map((r) => r.obligationKey);
  expect(listed).not.toContain("vat:2026-03-31");
  expect(listed).not.toContain("vat:2026-06-30");
  const up = await t.as.get(`${cal(t)}/upcoming?days=366`);
  expect(up.status, up.text).toBe(200);
  const upKeys = (up.body as Row[]).map((r) => r.obligationKey);
  for (const k of STALE_KEYS) expect(upKeys).not.toContain(k);
  // ...rows nobody acted on are removed, even one that had already sent a reminder.
  expect(await stored(t, "vat:2026-09-30")).toBeUndefined();
  expect(await stored(t, "vat:2026-12-31")).toBeUndefined();
}

describe("compliance calendar keeps rows a user has acted on when the VAT stagger changes", () => {
  it("a company that becomes a grouped NR client (Feb/May/Aug/Nov)", async () => {
    restore = freezeTime("2026-07-05T08:00:00Z");
    const t = await h.createTenant({ companyColumns: cols });
    await seedStaggerOne(t);
    await h.sql(`UPDATE companies SET name = $2, company_type = 'client' WHERE id = $1`, [
      t.company.id,
      GROUP_2_CLIENT,
    ]);
    await regen(t);
    expect((await liveVat(t)).map((r) => r.periodEnd)).toEqual(
      expect.arrayContaining(["2026-04-30", "2026-07-31", "2026-10-31"])
    );
    expect(await stored(t, "vat:2026-07-31")).toBeDefined();
    await expectKeptButNotLive(t);
  });

  it("a user changing the VAT start month in settings", async () => {
    restore = freezeTime("2026-07-05T08:00:00Z");
    const t = await h.createTenant({ companyColumns: cols });
    await seedStaggerOne(t);
    await h.sql(`UPDATE companies SET vat_period_start_month = 3 WHERE id = $1`, [t.company.id]);
    await regen(t);
    expect((await liveVat(t)).map((r) => r.periodEnd)).toEqual(
      expect.arrayContaining(["2026-05-31", "2026-08-31", "2026-11-30"])
    );
    await expectKeptButNotLive(t);
  });
});

describe("stagger flip back and the year rollover", () => {
  async function setGrouped(t: Tenant, grouped: boolean) {
    await h.sql(`UPDATE companies SET name = $2, company_type = 'client' WHERE id = $1`, [
      t.company.id,
      grouped ? GROUP_2_CLIENT : "Flip Back Co",
    ]);
  }
  async function firmRisk(t: Tenant): Promise<number> {
    const { buildFirmValueOps } = await import("../../server/services/firm-value-ops.service");
    const dash = await buildFirmValueOps([t.company.id], new Date());
    return dash.clients.find((c) => c.companyId === t.company.id)!.scores.complianceRisk;
  }

  it("a reminded-only row is replaced by a fresh one on flip back, reminded once per offset", async () => {
    restore = freezeTime("2026-10-14T08:00:00Z");
    const { runDeadlineScan } =
      await import("../../server/services/compliance-obligations.service");
    const t = await h.createTenant({ companyColumns: cols });
    await setGrouped(t, false);
    await regen(t);
    await settle();
    // Sep-2026 period (due 2026-10-28): a first reminder already went out.
    await setRow(t, "vat:2026-09-30", "reminders_sent", "30");
    await setGrouped(t, true);
    await regen(t);
    // Nobody acted on it: it is removed like any stale row.
    expect(await stored(t, "vat:2026-09-30")).toBeUndefined();
    // Flip back: a fresh row; 14 days before the due date it is reminded once, not twice.
    await setGrouped(t, false);
    await regen(t);
    expect((await stored(t, "vat:2026-09-30"))?.reminders_sent).toBe("");
    await runDeadlineScan(new Date());
    expect((await stored(t, "vat:2026-09-30"))?.reminders_sent).toBe("14");
    await runDeadlineScan(new Date());
    expect((await stored(t, "vat:2026-09-30"))?.reminders_sent).toBe("14");
  });

  it("on 1 January a kept row is not overdue, upcoming, next open or counted by the firm", async () => {
    restore = freezeTime("2026-07-05T08:00:00Z");
    const t = await h.createTenant({ companyColumns: cols });
    await seedStaggerOne(t);
    await h.sql(`UPDATE companies SET name = $2, company_type = 'client' WHERE id = $1`, [
      t.company.id,
      GROUP_2_CLIENT,
    ]);
    await regen(t);
    restore();
    restore = freezeTime("2027-01-01T08:00:00Z");
    // (Direct service reads: the test token would have expired across the date jump.)
    const { listCalendar, listUpcoming, nextOpenObligation } =
      await import("../../server/services/compliance-obligations.service");
    const kept = ["vat:2026-03-31", "vat:2026-06-30"];
    const all = await listCalendar(t.company.id, { from: "2026-01-01", to: "2027-12-31" });
    const keptRows = all.filter((x) => kept.includes(String(x.obligationKey)));
    expect(keptRows).toHaveLength(2);
    for (const r of keptRows) {
      expect(["dismissed", "completed"]).toContain(r.status);
    }
    const up = await listUpcoming(t.company.id, { days: 366 });
    for (const k of kept) expect(up.map((r) => r.obligationKey)).not.toContain(k);
    const next = await nextOpenObligation(t.company.id, "vat_return");
    expect(kept).not.toContain(next?.obligationKey);
    // Firm overdue count: only a manual row (NULL obligation_key) counts; the kept rows do not.
    await h.sql(
      `UPDATE compliance_calendar SET status = 'completed'
        WHERE company_id = $1 AND source = 'generated' AND status IN ('upcoming', 'overdue')`,
      [t.company.id]
    );
    const before = await firmRisk(t);
    // The kept rows add nothing to the firm risk: removing them leaves it unchanged.
    await h.sql(
      `DELETE FROM compliance_calendar WHERE company_id = $1 AND obligation_key = ANY($2)`,
      [t.company.id, kept]
    );
    expect(await firmRisk(t)).toBe(before);
    await h.sql(
      `INSERT INTO compliance_calendar (company_id, event_type, description, event_date, source)
       VALUES ($1, 'other', 'Manual overdue item', '2026-12-15', 'manual')`,
      [t.company.id]
    );
    expect(await firmRisk(t)).toBeGreaterThan(before);
  });
});

describe("/api/deadlines skips a VAT period that is already filed", () => {
  async function vatDue(t: Tenant): Promise<string> {
    const r = await t.as.get(`/api/deadlines?companyId=${t.company.id}`);
    expect(r.status, r.text).toBe(200);
    const row = (r.body as Row[]).find((d) => d.type === "vat_return")!;
    return String(row.dueDate).slice(0, 10);
  }

  it("shows the just-ended period until its return is filed, then the open period", async () => {
    // Quarter Jan-Mar ended; due 2026-04-28, still ahead on 2026-04-10.
    restore = freezeTime("2026-04-10T08:00:00Z");
    const t = await h.createTenant({ companyColumns: cols });
    expect(await vatDue(t)).toBe("2026-04-28");
    // A draft return does not count as filed.
    const g = await t.as.post(`/api/companies/${t.company.id}/vat-returns/generate`, {
      periodStart: "2026-01-01",
      periodEnd: "2026-03-31",
    });
    expect(g.status, g.text).toBe(201);
    expect(await vatDue(t)).toBe("2026-04-28");
    const sub = await t.as.post(`/api/vat-returns/${g.body.id}/submit`, {
      ftaReferenceNumber: "FTA-2",
    });
    expect(sub.status, sub.text).toBe(200);
    // Filed: the next deadline is the open Apr-Jun period (due 2026-07-28).
    expect(await vatDue(t)).toBe("2026-07-28");
  });
});
