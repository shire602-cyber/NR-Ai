/**
 * T-789: listPeriodsForCompany uses the same "covered" rule as listDueDates. A month that ends on
 * or before the latest filed return's end (here a filed Q1 return on a monthly company) is not an
 * overdue draft; a later month with no return still is.
 */
import { expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

it("T-789: a month inside an already-filed quarter is covered, not overdue", async () => {
  const t = await h.createTenant({
    companyColumns: {
      trn_vat_number: "100000000000003",
      emirate: "dubai",
      vat_filing_frequency: "Monthly",
      vat_period_start_month: 1,
    },
  });
  // Books started before 2026, so the January and February periods apply to this company.
  await h.sql(`UPDATE companies SET created_at = '2025-06-01T00:00:00Z' WHERE id = $1`, [
    t.company.id,
  ]);
  await h.sql(
    `INSERT INTO vat_returns
       (company_id, period_start, period_end, due_date, status, fta_reference_number,
        box12_total_due_tax, created_by, vat_stagger)
     VALUES ($1, '2026-01-01T00:00:00.000Z', '2026-03-31T23:59:59.999Z', '2026-04-28', 'filed',
             'ET-Q1', 100, $2, 'quarterly')`,
    [t.company.id, t.user.id]
  );
  const { listPeriodsForCompany } = await import("../../server/services/vat-autopilot.service");
  const periods = await listPeriodsForCompany(t.company.id, new Date("2026-06-15T00:00:00Z"), 8);
  const byEnd = (end: string) => periods.find((p) => p.periodEnd.slice(0, 10) === end);

  for (const end of ["2026-01-31", "2026-02-28"]) {
    const p = byEnd(end);
    expect(p, end).toBeTruthy();
    // No return of its own start+end, but covered by the filed quarter: never overdue.
    expect(p?.lifecycle).toBeNull();
    expect(p?.deadline.isOverdue, end).toBe(false);
  }
  // A month after the filed quarter with no return is still late.
  expect(byEnd("2026-04-30")?.deadline.isOverdue).toBe(true);
  // The payload names the filed return that contains each covered month.
  expect(byEnd("2026-01-31")?.coveredByReturnId).toBeTruthy();
  expect(byEnd("2026-04-30")?.coveredByReturnId).toBeNull();
});

it("T-789: a filed March does not cover unfiled January and February (gap stays overdue)", async () => {
  const t = await h.createTenant({
    companyColumns: {
      trn_vat_number: "100000000000003",
      emirate: "dubai",
      vat_filing_frequency: "Monthly",
      vat_period_start_month: 1,
    },
  });
  await h.sql(`UPDATE companies SET created_at = '2025-06-01T00:00:00Z' WHERE id = $1`, [
    t.company.id,
  ]);
  await h.sql(
    `INSERT INTO vat_returns
       (company_id, period_start, period_end, due_date, status, fta_reference_number,
        box12_total_due_tax, created_by, vat_stagger)
     VALUES ($1, '2026-03-01T00:00:00.000Z', '2026-03-31T23:59:59.999Z', '2026-04-28', 'filed',
             'ET-MAR', 10, $2, 'monthly')`,
    [t.company.id, t.user.id]
  );
  const { listPeriodsForCompany } = await import("../../server/services/vat-autopilot.service");
  const periods = await listPeriodsForCompany(t.company.id, new Date("2026-06-15T00:00:00Z"), 8);
  const byEnd = (end: string) => periods.find((p) => p.periodEnd.slice(0, 10) === end);
  for (const end of ["2026-01-31", "2026-02-28"]) {
    expect(byEnd(end)?.deadline.isOverdue, end).toBe(true);
    expect(byEnd(end)?.coveredByReturnId, end).toBeNull();
  }
  expect(byEnd("2026-03-31")?.lifecycle?.filed).toBe(true);
});

it("T-789: three filed months cover a quarterly period (contiguous union)", async () => {
  const t = await h.createTenant({
    companyColumns: {
      trn_vat_number: "100000000000003",
      emirate: "dubai",
      vat_filing_frequency: "Quarterly",
      vat_period_start_month: 1,
    },
  });
  await h.sql(`UPDATE companies SET created_at = '2025-06-01T00:00:00Z' WHERE id = $1`, [
    t.company.id,
  ]);
  for (const [s, e] of [
    ["01-01", "01-31"],
    ["02-01", "02-28"],
    ["03-01", "03-31"],
  ]) {
    await h.sql(
      `INSERT INTO vat_returns
         (company_id, period_start, period_end, due_date, status, fta_reference_number,
          box12_total_due_tax, created_by, vat_stagger)
       VALUES ($1, $3, $4, '2026-04-28', 'filed', $5, 10, $2, 'monthly')`,
      [t.company.id, t.user.id, `2026-${s}T00:00:00.000Z`, `2026-${e}T23:59:59.999Z`, `ET-${s}`]
    );
  }
  const { listPeriodsForCompany } = await import("../../server/services/vat-autopilot.service");
  const periods = await listPeriodsForCompany(t.company.id, new Date("2026-06-15T00:00:00Z"), 8);
  const q1 = periods.find((p) => p.periodEnd.slice(0, 10) === "2026-03-31");
  expect(q1?.coveredByReturnId).toBeTruthy();
  expect(q1?.deadline.isOverdue).toBe(false);
});
