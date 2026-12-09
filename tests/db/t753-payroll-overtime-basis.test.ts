/**
 * T-753: the monthly basic an item's overtime hours were priced on is stored at calculation
 * (payroll_items.overtime_basis_fils) with the manual overtime amount kept apart
 * (overtime_manual_fils), so a later salary change never re-prices overtime on an item edit.
 * Legacy rows (NULL columns, before migration 0181) keep the old behaviour.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function setup(name: string) {
  const t = await h.createTenant({ name });
  const emp = await t.as.post(`/api/companies/${t.company.id}/employees`, {
    fullName: "Overtime Worker",
    nationality: "IN",
    basicSalary: "10000.00",
    joinDate: "2020-03-01",
  });
  expect(emp.status, emp.text).toBe(201);
  const employeeId = emp.body.id as string;
  const set = await t.as.patch(`/api/employees/${employeeId}`, {
    openingGratuityProvision: "40000.00",
    openingGratuityAsOf: "2025-12-31",
  });
  expect(set.status, set.text).toBe(200);
  const run = await t.as.post(`/api/companies/${t.company.id}/payroll-runs`, {
    periodMonth: 1,
    periodYear: 2026,
  });
  expect(run.status, run.text).toBe(201);
  const runId = run.body.id as string;
  const calc = await t.as.post(`/api/payroll-runs/${runId}/calculate`, {});
  expect(calc.status, calc.text).toBe(200);
  const rows = (await t.as.get(`/api/payroll-runs/${runId}/items`)).body as Array<{ id: string }>;
  return { t, employeeId, runId, itemId: rows[0].id };
}

async function raise(t: Tenant, employeeId: string, basicSalary: string) {
  const r = await t.as.patch(`/api/employees/${employeeId}`, { basicSalary });
  expect(r.status, r.text).toBe(200);
}

async function item(runId: string) {
  const rows = await h.sql<Record<string, string | null>>(
    `SELECT overtime, overtime_hours, overtime_basis_fils, overtime_manual_fils
       FROM payroll_items WHERE payroll_run_id = $1`,
    [runId]
  );
  return rows[0];
}

/** Hours pay on a monthly basic: hours x 1.25 x basic / 30 / 8. */
const hoursPay = (hours: number, basic: number) => (hours * 1.25 * basic) / 240;

describe("T-753 payroll overtime basis stored at calculation", () => {
  it("calculation stores the monthly basic as the overtime basis", async () => {
    const { runId } = await setup("T753Store");
    const row = await item(runId);
    expect(Number(row.overtime_basis_fils)).toBe(1_000_000);
    expect(Number(row.overtime_manual_fils)).toBe(0);
  });

  it("an item edit after a raise prices hours on the stored basis, and keeps the manual amount", async () => {
    const { t, employeeId, runId, itemId } = await setup("T753Edit");
    const patch = (body: Record<string, unknown>) =>
      t.as.patch(`/api/payroll-items/${itemId}`, body);

    expect((await patch({ overtimeHours: 10 })).status).toBe(200);
    expect(Number((await item(runId)).overtime)).toBeCloseTo(hoursPay(10, 10000), 2);

    await raise(t, employeeId, "20000.00");
    // More hours after the raise: still priced on the 10,000 basis of the calculation.
    expect((await patch({ overtimeHours: 20 })).status).toBe(200);
    expect(Number((await item(runId)).overtime)).toBeCloseTo(hoursPay(20, 10000), 2);

    // A manual amount on top, then another raise and an hours-only edit: the manual 100 is
    // recovered from the stored amount, not from stored overtime minus hours on the new basic.
    expect((await patch({ overtime: "100.00" })).status).toBe(200);
    await raise(t, employeeId, "30000.00");
    expect((await patch({ overtimeHours: 5 })).status).toBe(200);
    const row = await item(runId);
    expect(Number(row.overtime)).toBeCloseTo(hoursPay(5, 10000) + 100, 2);
    expect(Number(row.overtime_manual_fils)).toBe(10_000);
    expect(Number(row.overtime_basis_fils)).toBe(1_000_000);
  });

  it("a recalculation keeps the manual amount after a raise and re-bases the hours", async () => {
    const { t, employeeId, runId, itemId } = await setup("T753Recalc");
    expect((await t.as.patch(`/api/payroll-items/${itemId}`, { overtimeHours: 10 })).status).toBe(
      200
    );
    expect((await t.as.patch(`/api/payroll-items/${itemId}`, { overtime: "100.00" })).status).toBe(
      200
    );
    await raise(t, employeeId, "20000.00");
    const calc = await t.as.post(`/api/payroll-runs/${runId}/calculate`, {});
    expect(calc.status, calc.text).toBe(200);
    const row = await item(runId);
    // Recalculation is a new calculation: hours at the new basic, manual 100 untouched.
    expect(Number(row.overtime)).toBeCloseTo(hoursPay(10, 20000) + 100, 2);
    expect(Number(row.overtime_basis_fils)).toBe(2_000_000);
    expect(Number(row.overtime_manual_fils)).toBe(10_000);
  });

  it("a legacy row with NULL columns keeps the old behaviour (current basic, derived manual)", async () => {
    const { t, employeeId, runId, itemId } = await setup("T753Legacy");
    const patch = (body: Record<string, unknown>) =>
      t.as.patch(`/api/payroll-items/${itemId}`, body);
    expect((await patch({ overtimeHours: 10 })).status).toBe(200);
    expect((await patch({ overtime: "100.00" })).status).toBe(200);
    await h.sql(
      `UPDATE payroll_items SET overtime_basis_fils = NULL, overtime_manual_fils = NULL
        WHERE payroll_run_id = $1`,
      [runId]
    );
    await raise(t, employeeId, "20000.00");
    // Old behaviour: basis is the current basic; manual = stored - hours on the current basic,
    // floored at 0 (hoursPay(10, 20000) exceeds the stored overtime, so the manual part drops).
    expect((await patch({ overtimeHours: 4 })).status).toBe(200);
    const row = await item(runId);
    expect(Number(row.overtime)).toBeCloseTo(hoursPay(4, 20000), 2);
    expect(Number(row.overtime_basis_fils)).toBe(2_000_000);
    expect(Number(row.overtime_manual_fils)).toBe(0);
  });
});
