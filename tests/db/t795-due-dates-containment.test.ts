/**
 * T-795: listDueDates uses the T-789 containment rule. A filed March return does not hide unfiled
 * January and February; three filed months do cover their quarter.
 */
import { expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

async function tenant(freq: "Monthly" | "Quarterly") {
  const t = await h.createTenant({
    companyColumns: {
      trn_vat_number: "100000000000003",
      emirate: "dubai",
      vat_filing_frequency: freq,
      vat_period_start_month: 1,
    },
  });
  await h.sql(
    `UPDATE companies SET created_at = '2026-01-01T00:00:00Z', tax_registration_date = NULL
     WHERE id = $1`,
    [t.company.id]
  );
  return t;
}

async function fileReturn(
  t: Awaited<ReturnType<typeof tenant>>,
  start: string,
  end: string,
  ref: string
) {
  await h.sql(
    `INSERT INTO vat_returns
       (company_id, period_start, period_end, due_date, status, fta_reference_number,
        box12_total_due_tax, created_by, vat_stagger)
     VALUES ($1, $3, $4, '2026-04-28', 'filed', $5, 10, $2, 'monthly')`,
    [t.company.id, t.user.id, `${start}T00:00:00.000Z`, `${end}T23:59:59.999Z`, ref]
  );
}

it("T-795: Jan and Feb unfiled, Mar filed -> the gap is listed as due and overdue", async () => {
  const t = await tenant("Monthly");
  await fileReturn(t, "2026-03-01", "2026-03-31", "ET-MAR");
  const { listDueDates } = await import("../../server/services/vat-autopilot.service");
  const dues = await listDueDates([t.company.id], new Date("2026-04-10T00:00:00Z"));
  const mine = dues.find((d) => d.companyId === t.company.id);
  // The oldest unfiled period of the gap (January) is listed; the old end-date rule skipped
  // the gap and jumped to April.
  expect(mine?.periodEnd.toISOString().slice(0, 10)).toBe("2026-01-31");
  expect(mine?.level).not.toBe("ok");
  expect(mine?.daysUntilDue).toBeLessThan(0);
});

it("T-795: three filed months cover the quarter, nothing extra is due", async () => {
  const t = await tenant("Quarterly");
  await fileReturn(t, "2026-01-01", "2026-01-31", "ET-JAN");
  await fileReturn(t, "2026-02-01", "2026-02-28", "ET-FEB");
  await fileReturn(t, "2026-03-01", "2026-03-31", "ET-MAR");
  const { listDueDates } = await import("../../server/services/vat-autopilot.service");
  const dues = await listDueDates([t.company.id], new Date("2026-04-10T00:00:00Z"));
  const mine = dues.find((d) => d.companyId === t.company.id);
  // Q1 is contained by the contiguous run, so the next period to file is Q2.
  expect(mine?.periodEnd.toISOString().slice(0, 10)).toBe("2026-06-30");
  expect(mine?.lifecycle).toBeNull();
});

it("T-795: a newer ended period does not displace the gap (clock after April)", async () => {
  const t = await tenant("Monthly");
  await fileReturn(t, "2026-03-01", "2026-03-31", "ET-MAR");
  const { listDueDates } = await import("../../server/services/vat-autopilot.service");
  const dues = await listDueDates([t.company.id], new Date("2026-05-10T00:00:00Z"));
  const mine = dues.find((d) => d.companyId === t.company.id);
  expect(mine?.periodEnd.toISOString().slice(0, 10)).toBe("2026-01-31");
  expect(mine?.level).not.toBe("ok");
  expect(mine?.daysUntilDue).toBeLessThan(0);
});

it("T-795: a stored draft row inside the gap gives the same answer", async () => {
  const t = await tenant("Monthly");
  await fileReturn(t, "2026-03-01", "2026-03-31", "ET-MAR");
  await h.sql(
    `INSERT INTO vat_return_periods
       (company_id, period_start, period_end, due_date, status, frequency)
     VALUES ($1, '2026-02-01T00:00:00.000Z', '2026-02-28T23:59:59.999Z', '2026-03-28',
             'draft', 'monthly')`,
    [t.company.id]
  );
  const { listDueDates } = await import("../../server/services/vat-autopilot.service");
  const dues = await listDueDates([t.company.id], new Date("2026-05-10T00:00:00Z"));
  const mine = dues.find((d) => d.companyId === t.company.id);
  expect(mine?.periodEnd.toISOString().slice(0, 10)).toBe("2026-01-31");
  expect(mine?.level).not.toBe("ok");
  expect(mine?.daysUntilDue).toBeLessThan(0);
});

it("T-795: quarterly filer with only monthly March filed still owes Q1 (clock July)", async () => {
  const t = await tenant("Quarterly");
  await fileReturn(t, "2026-03-01", "2026-03-31", "ET-MAR");
  const { listDueDates } = await import("../../server/services/vat-autopilot.service");
  const dues = await listDueDates([t.company.id], new Date("2026-07-10T00:00:00Z"));
  const mine = dues.find((d) => d.companyId === t.company.id);
  expect(mine?.periodEnd.toISOString().slice(0, 10)).toBe("2026-03-31");
  expect(mine?.level).not.toBe("ok");
  expect(mine?.daysUntilDue).toBeLessThan(0);
});
