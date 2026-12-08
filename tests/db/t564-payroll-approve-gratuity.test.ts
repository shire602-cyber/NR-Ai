/**
 * T-564: (1) approving a run after the employee's final settlement posted would double-book pay and
 * gratuity, so it is refused until the run is recalculated; (2) a recalculation recomputes the
 * gratuity true-up of manually edited (preserved) items, keeping their manual edits.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function setup(name: string) {
  const t = await h.createTenant({ name });
  const emp = await t.as.post(`/api/companies/${t.company.id}/employees`, {
    fullName: "Long Service",
    nationality: "IN",
    joinDate: "2020-03-01",
    basicSalary: "10000.00",
  });
  expect(emp.status, emp.text).toBe(201);
  const set = await t.as.patch(`/api/employees/${emp.body.id}`, {
    openingGratuityProvision: "40000.00",
    openingGratuityAsOf: "2025-12-31",
  });
  expect(set.status, set.text).toBe(200);
  return { t, employeeId: emp.body.id as string };
}

async function createRun(t: Tenant, month: number) {
  const r = await t.as.post(`/api/companies/${t.company.id}/payroll-runs`, {
    periodMonth: month,
    periodYear: 2026,
  });
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
}

async function calculate(t: Tenant, id: string) {
  const r = await t.as.post(`/api/payroll-runs/${id}/calculate`, {});
  expect(r.status, r.text).toBe(200);
}

const approve = (t: Tenant, id: string) => t.as.post(`/api/payroll-runs/${id}/approve`, {});

async function item(runId: string) {
  const rows = await h.sql<{
    gratuity_accrual: string;
    overtime: string;
    manually_edited: boolean;
  }>(
    `SELECT gratuity_accrual, overtime, manually_edited FROM payroll_items WHERE payroll_run_id = $1`,
    [runId]
  );
  return rows[0];
}

describe("T-564 payroll approval and preserved gratuity", () => {
  it("refuses approving a run calculated before the final settlement, allows it after recalculation", async () => {
    const { t, employeeId } = await setup("T564Settle");
    const jan = await createRun(t, 1);
    await calculate(t, jan);

    const settle = await t.as.post(`/api/companies/${t.company.id}/payroll/settlements`, {
      employeeId,
      terminationDate: "2026-01-15",
      reason: "Resignation",
      noticeDaysInLieu: 0,
      leaveEncashmentDays: 0,
    });
    expect(settle.status, settle.text).toBe(201);

    const blocked = await approve(t, jan);
    expect(blocked.status, blocked.text).toBe(409);
    expect(blocked.body.code).toBe("PAYROLL_RECALCULATE_REQUIRED");

    await calculate(t, jan);
    const ok = await approve(t, jan);
    expect(ok.status, ok.text).toBe(200);
    // The settled employee accrues no further gratuity in the recalculated run.
    expect(Number((await item(jan)).gratuity_accrual)).toBe(0);
  });

  it("re-prorates a manually edited item of the settled employee and keeps its manual overtime", async () => {
    const { t, employeeId } = await setup("T564EditedSettled");
    const jan = await createRun(t, 1);
    await calculate(t, jan);
    const items = (await t.as.get(`/api/payroll-runs/${jan}/items`)).body as Array<{ id: string }>;
    expect(
      (await t.as.patch(`/api/payroll-items/${items[0].id}`, { overtimeHours: 10 })).status
    ).toBe(200);
    const settle = await t.as.post(`/api/companies/${t.company.id}/payroll/settlements`, {
      employeeId,
      terminationDate: "2026-01-15",
      reason: "Resignation",
      noticeDaysInLieu: 0,
      leaveEncashmentDays: 0,
    });
    expect(settle.status, settle.text).toBe(201);
    expect((await approve(t, jan)).status).toBe(409);

    await calculate(t, jan);
    const rows = await h.sql<{
      basic_salary: string;
      overtime: string;
      overtime_hours: string;
      manually_edited: boolean;
      gratuity_accrual: string;
    }>(
      `SELECT basic_salary, overtime, overtime_hours, manually_edited, gratuity_accrual
         FROM payroll_items WHERE payroll_run_id = $1`,
      [jan]
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].manually_edited).toBe(true);
    expect(Number(rows[0].basic_salary)).toBeCloseTo((10000 * 15) / 31, 2);
    expect(Number(rows[0].overtime_hours)).toBe(10);
    expect(Number(rows[0].overtime)).toBeGreaterThan(0);
    expect(Number(rows[0].gratuity_accrual)).toBe(0);
    expect((await approve(t, jan)).status).toBe(200);
  });

  it("recomputes gratuity_accrual on a preserved manual item and keeps the manual edit", async () => {
    const { t } = await setup("T564Preserved");
    const jan = await createRun(t, 1);
    const feb = await createRun(t, 2);
    await calculate(t, jan);
    await calculate(t, feb);
    const janGratuity = Number((await item(jan)).gratuity_accrual);
    expect(janGratuity).toBeGreaterThan(0);

    const items = (await t.as.get(`/api/payroll-runs/${feb}/items`)).body as Array<{ id: string }>;
    const edit = await t.as.patch(`/api/payroll-items/${items[0].id}`, { overtimeHours: 10 });
    expect(edit.status, edit.text).toBe(200);
    const before = await item(feb);
    expect(before.manually_edited).toBe(true);
    const beforeGratuity = Number(before.gratuity_accrual);
    // Feb's catch-up includes January while January is unapproved.
    expect(beforeGratuity).toBeGreaterThan(janGratuity);

    expect((await approve(t, jan)).status).toBe(200);
    expect((await approve(t, feb)).status).toBe(409);
    await calculate(t, feb);

    const after = await item(feb);
    expect(after.manually_edited).toBe(true);
    expect(after.overtime).toBe(before.overtime);
    expect(Number(after.gratuity_accrual)).toBeCloseTo(beforeGratuity - janGratuity, 2);
    expect((await approve(t, feb)).status).toBe(200);
  });
});
