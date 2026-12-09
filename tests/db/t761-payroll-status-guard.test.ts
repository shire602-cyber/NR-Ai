/**
 * T-761: an employee set inactive or archived after a payroll run was calculated still has a
 * full-month item in it, so approval is refused (PAYROLL_RECALCULATE_REQUIRED) until the run is
 * recalculated. A status change before the calculation, or an unknown (NULL) change time, never
 * blocks.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function setup(name: string) {
  const t = await h.createTenant({ name });
  const emp = await t.as.post(`/api/companies/${t.company.id}/employees`, {
    fullName: "Status Guard",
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

async function calculatedRun(t: Tenant) {
  const r = await t.as.post(`/api/companies/${t.company.id}/payroll-runs`, {
    periodMonth: 1,
    periodYear: 2026,
  });
  expect(r.status, r.text).toBe(201);
  const calc = await t.as.post(`/api/payroll-runs/${r.body.id}/calculate`, {});
  expect(calc.status, calc.text).toBe(200);
  return r.body.id as string;
}

const approve = (t: Tenant, id: string) => t.as.post(`/api/payroll-runs/${id}/approve`, {});

describe("T-761 payroll approve guard for a deactivated employee", () => {
  it("blocks approval when the employee was set inactive after calculation", async () => {
    const { t, employeeId } = await setup("T761Inactive");
    const run = await calculatedRun(t);
    const p = await t.as.patch(`/api/employees/${employeeId}`, { status: "inactive" });
    expect(p.status, p.text).toBe(200);

    const blocked = await approve(t, run);
    expect(blocked.status, blocked.text).toBe(409);
    expect(blocked.body.code).toBe("PAYROLL_RECALCULATE_REQUIRED");
  });

  it("blocks approval when the employee was archived after calculation", async () => {
    const { t, employeeId } = await setup("T761Archived");
    const run = await calculatedRun(t);
    const a = await t.as.post(`/api/employees/${employeeId}/archive`, {});
    expect(a.status, a.text).toBe(200);

    const blocked = await approve(t, run);
    expect(blocked.status, blocked.text).toBe(409);
    expect(blocked.body.code).toBe("PAYROLL_RECALCULATE_REQUIRED");
  });

  it("does not block when the change predates the calculation", async () => {
    const { t, employeeId } = await setup("T761Before");
    const run = await calculatedRun(t);
    const p = await t.as.patch(`/api/employees/${employeeId}`, { status: "inactive" });
    expect(p.status, p.text).toBe(200);
    await h.sql(
      `UPDATE employees
          SET status_changed_at = (SELECT calculated_at FROM payroll_runs WHERE id = $2) - interval '1 hour'
        WHERE id = $1`,
      [employeeId, run]
    );
    const ok = await approve(t, run);
    expect(ok.status, ok.text).toBe(200);
  });

  it("does not block when the change time is unknown (NULL)", async () => {
    const { t, employeeId } = await setup("T761Null");
    const run = await calculatedRun(t);
    const p = await t.as.patch(`/api/employees/${employeeId}`, { status: "inactive" });
    expect(p.status, p.text).toBe(200);
    await h.sql(`UPDATE employees SET status_changed_at = NULL WHERE id = $1`, [employeeId]);
    const ok = await approve(t, run);
    expect(ok.status, ok.text).toBe(200);
  });
});
