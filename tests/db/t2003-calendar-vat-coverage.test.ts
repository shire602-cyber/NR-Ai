/**
 * T-2003: the compliance calendar covers every VAT period the VAT autopilot can list, so an older
 * gap period (a 2025 quarter for a company that files in 2026) can be dismissed as "filed
 * elsewhere" through the real PATCH route, and dismissing it moves listDueDates off that gap.
 * Nothing is generated before the books / registration start. Keys match the autopilot's
 * lifecycleKey. The default calendar view hides older periods that are already filed.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();
let NOW = new Date("2026-12-09T08:00:00Z");
const DEC = NOW;

beforeEach(() => {
  NOW = DEC;
  // The PATCH route reads the real clock (ensureGenerated), so pin Date only.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

async function tenant(frequency: "Monthly" | "Quarterly", createdAt = "2025-01-01T00:00:00Z") {
  const t = await h.createTenant({
    companyColumns: {
      trn_vat_number: "100000000000003",
      emirate: "dubai",
      vat_filing_frequency: frequency,
      vat_period_start_month: 1,
    },
  });
  await h.sql(
    `UPDATE companies SET created_at = $2::timestamptz, tax_registration_date = NULL
     WHERE id = $1`,
    [t.company.id, createdAt]
  );
  return t;
}

async function fileReturn(
  t: Awaited<ReturnType<typeof tenant>>,
  start: string,
  end: string,
  stagger: "monthly" | "quarterly"
) {
  await h.sql(
    `INSERT INTO vat_returns
       (company_id, period_start, period_end, due_date, status, fta_reference_number,
        box12_total_due_tax, created_by, vat_stagger)
     VALUES ($1, $2::timestamptz, $3::timestamptz, $3::date, 'filed', 'ET-REF', 10, $4, $5)`,
    [t.company.id, `${start}T00:00:00.000Z`, `${end}T23:59:59.999Z`, t.user.id, stagger]
  );
}

const day = (d: Date | undefined) => d?.toISOString().slice(0, 10);

async function due(t: Awaited<ReturnType<typeof tenant>>) {
  const { listDueDates } = await import("../../server/services/vat-autopilot.service");
  const dues = await listDueDates([t.company.id], NOW);
  return dues.find((d) => d.companyId === t.company.id);
}

async function dismiss(t: Awaited<ReturnType<typeof tenant>>, periodEnd: string) {
  const res = await t.as.patch(
    `/api/companies/${t.company.id}/compliance-calendar/${encodeURIComponent(`preview:vat:${periodEnd}`)}`,
    { status: "dismissed", note: "Filed with the previous accountant" }
  );
  expect(res.status, res.text).toBe(200);
}

it("T-2003: quarterly filer with 2025 books: 2025 quarters exist and dismissing them moves the gap", async () => {
  const t = await tenant("Quarterly");
  await fileReturn(t, "2026-01-01", "2026-03-31", "quarterly");
  const { listCalendar } = await import("../../server/services/compliance-obligations.service");

  // Before: the live calendar previews the 2025 gap quarters, and the autopilot is pinned to Q1 2025.
  const before = await listCalendar(t.company.id, { now: NOW });
  const vatKeys = before
    .filter((r) => r.obligationType === "vat_return")
    .map((r) => r.obligationKey);
  for (const end of ["2025-03-31", "2025-06-30", "2025-09-30", "2025-12-31"]) {
    expect(vatKeys).toContain(`vat:${end}`);
  }
  expect(day((await due(t))?.periodEnd)).toBe("2025-03-31");

  for (const end of ["2025-03-31", "2025-06-30", "2025-09-30"]) {
    await dismiss(t, end);
    const stored = await h.sql<{ status: string; period_start: string; period_end: string }>(
      `SELECT status, period_start::text AS period_start, period_end::text AS period_end
         FROM compliance_calendar WHERE company_id = $1 AND obligation_key = $2`,
      [t.company.id, `vat:${end}`]
    );
    expect(stored[0]).toMatchObject({ status: "dismissed", period_end: end });
  }
  const afterThree = await due(t);
  expect(day(afterThree?.periodEnd)).toBe("2025-12-31");
  await dismiss(t, "2025-12-31");
  const moved = await due(t);
  expect(day(moved?.periodEnd)).not.toMatch(/^2025-/);
  // Q1 2026 is filed in-app; with no earlier gap the latest period is the one still to file.
  expect(day(moved?.periodEnd)).toBe("2026-09-30");

  // Undoing a dismissal from the calendar makes that period due again.
  const row = (await listCalendar(t.company.id, { now: NOW })).find(
    (r) => r.obligationKey === "vat:2025-09-30"
  );
  expect(row?.status).toBe("dismissed");
  const undo = await t.as.patch(`/api/companies/${t.company.id}/compliance-calendar/${row!.id}`, {
    status: "upcoming",
  });
  expect(undo.status, undo.text).toBe(200);
  expect(day((await due(t))?.periodEnd)).toBe("2025-09-30");
});

it("T-2003: nothing is generated before the books start", async () => {
  // Books start mid-2025: the Q1 2025 quarter ended before it.
  const t = await tenant("Quarterly", "2025-07-15T00:00:00Z");
  const { ensureGenerated, listCalendar } =
    await import("../../server/services/compliance-obligations.service");
  await ensureGenerated(t.company.id, NOW);
  const stored = await h.sql<{ obligation_key: string }>(
    `SELECT obligation_key FROM compliance_calendar
      WHERE company_id = $1 AND obligation_type = 'vat_return'`,
    [t.company.id]
  );
  const keys = stored.map((r) => r.obligation_key);
  expect(keys).not.toContain("vat:2025-03-31");
  expect(keys).not.toContain("vat:2024-12-31");
  expect(keys).toContain("vat:2025-09-30");
  const live = await listCalendar(t.company.id, { now: NOW });
  expect(live.some((r) => r.obligationKey === "vat:2025-03-31")).toBe(false);
  const res = await t.as.patch(
    `/api/companies/${t.company.id}/compliance-calendar/${encodeURIComponent("preview:vat:2025-03-31")}`,
    { status: "dismissed", note: "Not applicable" }
  );
  expect(res.status).toBe(404);
});

it("T-2003: another company's calendar is untouched", async () => {
  const a = await tenant("Quarterly");
  const b = await tenant("Quarterly");
  await fileReturn(a, "2026-01-01", "2026-03-31", "quarterly");
  await fileReturn(b, "2026-01-01", "2026-03-31", "quarterly");
  await dismiss(a, "2025-03-31");
  expect(day((await due(b))?.periodEnd)).toBe("2025-03-31");
  const rows = await h.sql(
    `SELECT 1 FROM compliance_calendar
      WHERE company_id = $1 AND obligation_key = 'vat:2025-03-31' AND status = 'dismissed'`,
    [b.company.id]
  );
  expect(rows.length).toBe(0);
});

it("T-2003: a monthly filer gets the same", async () => {
  // Clock in Feb 2026: the autopilot lists Jan 2026 back to Jun 2025, so Jun-Nov 2025 are due
  // before the current year and only reachable through the historic coverage.
  NOW = new Date("2026-02-09T08:00:00Z");
  vi.setSystemTime(NOW);
  const t = await tenant("Monthly");
  await fileReturn(t, "2025-11-01", "2025-11-30", "monthly");
  const { listCalendar } = await import("../../server/services/compliance-obligations.service");
  const live = await listCalendar(t.company.id, { now: NOW });
  const keys = live.filter((r) => r.obligationType === "vat_return").map((r) => r.obligationKey);
  for (const end of ["2025-06-30", "2025-07-31", "2025-08-31", "2025-10-31"]) {
    expect(keys).toContain(`vat:${end}`);
  }
  expect(keys).not.toContain("vat:2025-11-30"); // filed: hidden from the default view
  expect(day((await due(t))?.periodEnd)).toBe("2025-06-30");
  await dismiss(t, "2025-06-30");
  expect(day((await due(t))?.periodEnd)).toBe("2025-07-31");
  const stored = await h.sql<{ status: string; period_start: string }>(
    `SELECT status, period_start::text AS period_start FROM compliance_calendar
      WHERE company_id = $1 AND obligation_key = 'vat:2025-06-30'`,
    [t.company.id]
  );
  expect(stored[0]).toMatchObject({ status: "dismissed", period_start: "2025-06-01" });
});

it("T-2003: an older filed period is not shown by default, an open one is", async () => {
  const t = await tenant("Quarterly");
  await fileReturn(t, "2025-01-01", "2025-03-31", "quarterly");
  const { listCalendar, ensureGenerated } =
    await import("../../server/services/compliance-obligations.service");
  const check = async () => {
    const rows = await listCalendar(t.company.id, { now: NOW });
    const keys = rows.filter((r) => r.obligationType === "vat_return").map((r) => r.obligationKey);
    expect(keys).not.toContain("vat:2025-03-31");
    expect(keys).toContain("vat:2025-06-30");
  };
  await check();
  await ensureGenerated(t.company.id, NOW);
  await check();
});

async function seedRow(
  t: Awaited<ReturnType<typeof tenant>>,
  start: string,
  end: string,
  due: string,
  status: "upcoming" | "overdue" | "dismissed" | "completed"
) {
  await h.sql(
    `INSERT INTO compliance_calendar
       (company_id, event_type, description, event_date, status, source, obligation_key,
        obligation_type, period_start, period_end)
     VALUES ($1, 'vat_filing', 'VAT return', $4::date, $5, 'generated', $6, 'vat_return',
             $2::date, $3::date)`,
    [t.company.id, start, end, due, status, `vat:${end}`]
  );
}

async function storedVat(t: Awaited<ReturnType<typeof tenant>>) {
  const rows = await h.sql<{ obligation_key: string; status: string }>(
    `SELECT obligation_key, status FROM compliance_calendar
      WHERE company_id = $1 AND obligation_type = 'vat_return'`,
    [t.company.id]
  );
  return Object.fromEntries(rows.map((r) => [r.obligation_key, r.status]));
}

it("T-2003: a stagger change removes stale open historic rows, keeps dismissed/completed ones and rows outside the window", async () => {
  const t = await tenant("Quarterly");
  await h.sql(`UPDATE companies SET vat_period_start_month = 2 WHERE id = $1`, [t.company.id]);
  const { ensureGenerated, listCalendar } =
    await import("../../server/services/compliance-obligations.service");
  // Rows from the old (Jan/Apr/Jul/Oct) stagger: ends Mar/Jun/Sep no longer exist.
  await seedRow(t, "2025-04-01", "2025-06-30", "2025-07-28", "overdue");
  await seedRow(t, "2025-07-01", "2025-09-30", "2025-10-28", "dismissed");
  await seedRow(t, "2025-01-01", "2025-03-31", "2025-04-28", "completed");
  await seedRow(t, "2023-01-01", "2023-03-31", "2023-04-28", "overdue"); // outside the window
  const hidden = await listCalendar(t.company.id, { now: NOW });
  expect(hidden.some((r) => r.obligationKey === "vat:2025-06-30")).toBe(false);
  await ensureGenerated(t.company.id, NOW);
  const after = await storedVat(t);
  expect(after["vat:2025-06-30"]).toBeUndefined();
  expect(after["vat:2025-09-30"]).toBe("dismissed");
  expect(after["vat:2025-03-31"]).toBe("completed");
  expect(after["vat:2023-03-31"]).toBe("overdue");
});

it("T-2003: a frequency change (monthly to quarterly) removes the stale open month rows only", async () => {
  NOW = new Date("2026-12-09T08:00:00Z");
  const t = await tenant("Quarterly");
  const { ensureGenerated } = await import("../../server/services/compliance-obligations.service");
  await seedRow(t, "2025-07-01", "2025-07-31", "2025-08-28", "overdue");
  await seedRow(t, "2025-08-01", "2025-08-31", "2025-09-28", "dismissed");
  await seedRow(t, "2025-10-01", "2025-10-31", "2025-11-28", "completed");
  await seedRow(t, "2024-05-01", "2024-05-31", "2024-06-28", "overdue"); // outside the window
  await ensureGenerated(t.company.id, NOW);
  const after = await storedVat(t);
  expect(after["vat:2025-07-31"]).toBeUndefined();
  expect(after["vat:2025-08-31"]).toBe("dismissed");
  expect(after["vat:2025-10-31"]).toBe("completed");
  expect(after["vat:2024-05-31"]).toBe("overdue");
  expect(after["vat:2025-09-30"]).toBeDefined();
});

it("T-2003: a quarterly to monthly change drops a dismissal whose range changed", async () => {
  NOW = new Date("2026-02-09T08:00:00Z");
  vi.setSystemTime(NOW);
  const t = await tenant("Monthly");
  const { ensureGenerated } = await import("../../server/services/compliance-obligations.service");
  await seedRow(t, "2025-07-01", "2025-09-30", "2025-10-28", "dismissed"); // was quarterly
  await ensureGenerated(t.company.id, NOW);
  const rows = await h.sql<{ status: string; period_start: string }>(
    `SELECT status, period_start::text AS period_start FROM compliance_calendar
      WHERE company_id = $1 AND obligation_key = 'vat:2025-09-30'`,
    [t.company.id]
  );
  expect(rows[0].period_start).toBe("2025-09-01");
  expect(rows[0].status).not.toBe("dismissed");
});

it("T-2003: registration recorded later removes the older open rows that no longer apply", async () => {
  const t = await tenant("Quarterly");
  const { ensureGenerated, listCalendar } =
    await import("../../server/services/compliance-obligations.service");
  await ensureGenerated(t.company.id, NOW);
  const before = await storedVat(t);
  expect(before["vat:2025-03-31"]).toBeDefined();
  expect(before["vat:2025-06-30"]).toBeDefined();
  await h.sql(`UPDATE companies SET tax_registration_date = '2025-08-01T00:00:00Z' WHERE id = $1`, [
    t.company.id,
  ]);
  // Read: hidden at once, before any regeneration.
  const live = await listCalendar(t.company.id, { now: NOW });
  const keys = live.map((r) => r.obligationKey);
  expect(keys).not.toContain("vat:2025-03-31");
  expect(keys).not.toContain("vat:2025-06-30");
  expect(keys).toContain("vat:2025-09-30");
  await ensureGenerated(t.company.id, NOW);
  const after = await storedVat(t);
  expect(after["vat:2025-03-31"]).toBeUndefined();
  expect(after["vat:2025-06-30"]).toBeUndefined();
  expect(after["vat:2025-09-30"]).toBeDefined();
});

it("T-2003: a filed older return stays in the compliance overview (lastReturn, audit readiness)", async () => {
  const t = await tenant("Quarterly");
  const { ensureGenerated } = await import("../../server/services/compliance-obligations.service");
  // October 2025: Q3 is filed in-app and the (then current-year) calendar stores it as completed.
  NOW = new Date("2025-11-05T08:00:00Z");
  vi.setSystemTime(NOW);
  await fileReturn(t, "2025-07-01", "2025-09-30", "quarterly");
  await ensureGenerated(t.company.id, NOW);
  // January 2026: Q3 2025 is now an older period inside the autopilot's lookback.
  NOW = new Date("2026-01-15T08:00:00Z");
  vi.setSystemTime(NOW);
  await ensureGenerated(t.company.id, NOW);
  const o = await t.as.get(`/api/companies/${t.company.id}/compliance/overview`);
  expect(o.status, o.text).toBe(200);
  expect(o.body.vatStatus.lastReturn.slice(0, 10)).toBe("2025-09-30");
  const check = (
    o.body.auditReadiness.checks as Array<{ key: string; explanation: string; score: number }>
  ).find((c) => c.key === "vat_returns");
  // Q1, Q2 (open, overdue) and Q3 (filed) were due; Q4 is due on 28 Jan.
  expect(check?.explanation).toContain("1 of 3");
});
