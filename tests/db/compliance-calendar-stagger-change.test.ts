/**
 * Follow-up to #283: when the VAT stagger changes (a company becomes a grouped NR client, or the
 * user edits the start month), regeneration removes only untouched stale rows. A row the user
 * marked not applicable or completed, or that already sent reminders, is kept as history, with its
 * status untouched, but is no longer a live obligation (calendar, upcoming, reminders, forecast,
 * firm overdue counts) until the stagger produces its key again. Also: /api/deadlines skips a
 * period whose return is already filed.
 */
import { afterEach, describe, expect, it } from "vitest";
import { freezeTime, postJournalEntry, useHarness, type Tenant } from "./harness";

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
  // Rows a user acted on (or that sent reminders) survive with their status...
  expect((await stored(t, "vat:2026-03-31"))?.status).toBe("dismissed");
  expect((await stored(t, "vat:2026-06-30"))?.status).toBe("completed");
  const reminded = await stored(t, "vat:2026-09-30");
  expect(reminded?.reminders_sent).toBe("30");
  // ...a system sweep never rewrites a status (it must not look like a user dismissal)...
  expect(reminded?.status).not.toBe("dismissed");
  // ...the untouched old row is gone...
  expect(await stored(t, "vat:2026-12-31")).toBeUndefined();
  // ...and none of the stale rows is a live obligation.
  const keys = (await liveVat(t)).map((r) => r.obligationKey);
  for (const k of STALE_KEYS) expect(keys).not.toContain(k);
  const up = await t.as.get(`${cal(t)}/upcoming?days=366`);
  expect(up.status, up.text).toBe(200);
  const upKeys = (up.body as Row[]).map((r) => r.obligationKey);
  for (const k of STALE_KEYS) expect(upKeys).not.toContain(k);
  // The stored-only read the reminder scan uses offers no reminder candidate either, even though
  // the kept row is still upcoming.
  const { listCalendar } = await import("../../server/services/compliance-obligations.service");
  const scan = await listCalendar(t.company.id, { live: false });
  expect(scan.map((r) => r.obligationKey)).not.toContain("vat:2026-09-30");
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

describe("a kept row comes back when the stagger flips back", () => {
  async function setGrouped(t: Tenant, grouped: boolean) {
    await h.sql(`UPDATE companies SET name = $2, company_type = $3 WHERE id = $1`, [
      t.company.id,
      grouped ? GROUP_2_CLIENT : "Flip Back Co",
      "client",
    ]);
  }
  async function firmRisk(t: Tenant): Promise<number> {
    const { buildFirmValueOps } = await import("../../server/services/firm-value-ops.service");
    const dash = await buildFirmValueOps([t.company.id], new Date());
    return dash.clients.find((c) => c.companyId === t.company.id)!.scores.complianceRisk;
  }
  async function forecastVatSources(t: Tenant): Promise<Array<string | undefined>> {
    const { generateCashFlowForecast } =
      await import("../../server/services/cashflow-forecast.service");
    const f = await generateCashFlowForecast(t.company.id, { days: 90 });
    return f.items.filter((i) => i.kind === "vat").map((i) => i.sourceId);
  }

  it("is not listed, forecast or reminded while stale, and is live again with its history after", async () => {
    restore = freezeTime("2026-10-14T08:00:00Z");
    const { runDeadlineScan } =
      await import("../../server/services/compliance-obligations.service");
    const t = await h.createTenant({ companyColumns: cols });
    await setGrouped(t, false);
    await regen(t);
    // VAT payable on the books so the cash-flow forecast has a VAT payment to place.
    await postJournalEntry(t, {
      date: "2026-10-01",
      lines: [
        { code: "1010", debit: 100 },
        { code: "2020", credit: 100 },
      ],
    });
    await settle();
    // Sep-2026 period (due 2026-10-28): a first reminder already went out.
    await setRow(t, "vat:2026-09-30", "reminders_sent", "30");
    const rowId = (await stored(t, "vat:2026-09-30"))!.id as string;
    expect(await forecastVatSources(t)).toContain(rowId);

    // Stagger changes to the group's: the row is kept as it was, but is not live.
    await setGrouped(t, true);
    await regen(t);
    expect(await stored(t, "vat:2026-09-30")).toMatchObject({
      status: "upcoming",
      reminders_sent: "30",
    });
    expect((await liveVat(t)).map((r) => r.obligationKey)).not.toContain("vat:2026-09-30");
    const up = await t.as.get(`${cal(t)}/upcoming?days=60`);
    expect((up.body as Row[]).map((r) => r.obligationKey)).not.toContain("vat:2026-09-30");
    expect(await forecastVatSources(t)).not.toContain(rowId);
    await runDeadlineScan(new Date());
    expect((await stored(t, "vat:2026-09-30"))?.reminders_sent).toBe("30");

    // Stagger flips back: the same row is live again, upcoming, and reminded by the normal rules
    // (14 days before 2026-10-28), keeping the history of the earlier reminder.
    await setGrouped(t, false);
    await regen(t);
    expect(await stored(t, "vat:2026-09-30")).toMatchObject({
      status: "upcoming",
      reminders_sent: "30",
    });
    expect((await liveVat(t)).find((r) => r.obligationKey === "vat:2026-09-30")?.status).toBe(
      "upcoming"
    );
    const up2 = await t.as.get(`${cal(t)}/upcoming?days=60`);
    expect((up2.body as Row[]).map((r) => r.obligationKey)).toContain("vat:2026-09-30");
    expect(await forecastVatSources(t)).toContain(rowId);
    await runDeadlineScan(new Date());
    expect((await stored(t, "vat:2026-09-30"))?.reminders_sent).toBe("30,14");
  });

  it("firm overdue counts ignore the kept stale row and count it again after the flip back", async () => {
    restore = freezeTime("2026-10-30T08:00:00Z"); // the Sep-2026 period (due 2026-10-28) is overdue
    const t = await h.createTenant({ companyColumns: cols });
    await setGrouped(t, false);
    await regen(t);
    await settle();
    await setRow(t, "vat:2026-09-30", "reminders_sent", "30");
    // Park every other open row so the overdue count (capped in the score) moves with this one.
    const park = () =>
      h.sql(
        `UPDATE compliance_calendar SET status = 'completed'
          WHERE company_id = $1 AND obligation_key <> 'vat:2026-09-30' AND status <> 'completed'`,
        [t.company.id]
      );
    await park();
    // A completed row never counts: that is the reference for "not counted".
    expect((await stored(t, "vat:2026-09-30"))?.status).toBe("overdue");
    const live = await firmRisk(t);
    await setRow(t, "vat:2026-09-30", "status", "completed");
    expect(live).toBeGreaterThan(await firmRisk(t)); // while live, it counts
    await setRow(t, "vat:2026-09-30", "status", "overdue");

    await setGrouped(t, true);
    await regen(t);
    expect((await stored(t, "vat:2026-09-30"))?.status).toBe("overdue");
    await park();
    const stale = await firmRisk(t);
    await setRow(t, "vat:2026-09-30", "status", "completed");
    expect(stale).toBe(await firmRisk(t)); // the kept stale row adds nothing
    await setRow(t, "vat:2026-09-30", "status", "overdue");

    await setGrouped(t, false);
    await regen(t);
    await park();
    expect(await firmRisk(t)).toBe(live);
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
