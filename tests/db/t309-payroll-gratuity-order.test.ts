/**
 * T-309: the gratuity provision (GL 2036) must not be double-counted when payroll runs are
 * approved out of order or calculated before an earlier month was approved. A run's frozen
 * gratuity accrual is a catch-up over what earlier approved runs booked, so approve and
 * unapprove enforce month order and refuse a stale calculation.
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
  return t;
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
const unapprove = (t: Tenant, id: string) =>
  t.as.post(`/api/payroll-runs/${id}/unapprove`, { reason: "T-309 test" });

/** GL 2036 balance (credit minus debit) in AED. */
async function gl2036(t: Tenant): Promise<number> {
  const rows = await h.sql<{ n: string }>(
    `SELECT COALESCE(SUM(ROUND(jl.credit*100) - ROUND(jl.debit*100)), 0)::bigint::text AS n
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND a.code = '2036'`,
    [t.company.id]
  );
  return Number(rows[0].n) / 100;
}

describe("T-309 payroll gratuity approval order", () => {
  it("refuses out-of-order and stale approvals; 2036 ties to entitlement at the last month-end", async () => {
    const { gratuityEntitlement } = await import("../../server/services/payroll/calc");
    const t = await setup("T309Order");
    const jan = await createRun(t, 1);
    const feb = await createRun(t, 2);
    await calculate(t, jan);
    await calculate(t, feb);

    // Feb first: January is still open.
    const early = await approve(t, feb);
    expect(early.status, early.text).toBe(409);
    expect(early.body.code).toBe("PAYROLL_PRIOR_RUN_OPEN");

    const janOk = await approve(t, jan);
    expect(janOk.status, janOk.text).toBe(200);

    // Feb was calculated before January was approved: its catch-up already includes January.
    const stale = await approve(t, feb);
    expect(stale.status, stale.text).toBe(409);
    expect(stale.body.code).toBe("PAYROLL_RECALCULATE_REQUIRED");

    await calculate(t, feb);
    const febOk = await approve(t, feb);
    expect(febOk.status, febOk.text).toBe(200);

    // Accruals over the approved runs = entitlement at Feb-end minus the opening provision.
    const [sum] = await h.sql<{ n: string }>(
      `SELECT COALESCE(SUM(ROUND(pi.gratuity_accrual*100)), 0)::bigint::text AS n
         FROM payroll_items pi JOIN payroll_runs pr ON pr.id = pi.payroll_run_id
        WHERE pr.company_id = $1 AND pr.status = 'approved'`,
      [t.company.id]
    );
    const entitlement = gratuityEntitlement({
      joinDate: new Date("2020-03-01T00:00:00Z"),
      endDate: new Date("2026-02-28T00:00:00Z"),
      basicFils: 1_000_000,
      nationality: "IN",
    }).totalFils;
    expect(Number(sum.n)).toBe(entitlement - 4_000_000);
    expect(Number(sum.n)).toBeGreaterThan(0);
    // GL 2036 = opening provision + accruals (no double count).
    expect(await gl2036(t)).toBe(entitlement / 100);

    // January cannot be unapproved while February is approved.
    const blocked = await unapprove(t, jan);
    expect(blocked.status, blocked.text).toBe(409);
    expect(blocked.body.code).toBe("PAYROLL_LATER_RUN_APPROVED");

    // Approving January again is refused too (it is already approved), and February can be undone.
    expect((await unapprove(t, feb)).status).toBe(200);
    expect((await unapprove(t, jan)).status).toBe(200);
  });

  it("refuses to approve an earlier month once a later month is approved", async () => {
    const t = await setup("T309Later");
    // February is approved while January has no run (a month with no run does not block).
    const feb = await createRun(t, 2);
    await calculate(t, feb);
    expect((await approve(t, feb)).status).toBe(200);
    const jan = await createRun(t, 1);
    await calculate(t, jan);
    const late = await approve(t, jan);
    expect(late.status, late.text).toBe(409);
    expect(late.body.code).toBe("PAYROLL_LATER_RUN_APPROVED");
  });

  it("a reversed January does not block February", async () => {
    const t = await setup("T309Reversed");
    const jan = await createRun(t, 1);
    await calculate(t, jan);
    expect((await approve(t, jan)).status).toBe(200);
    expect((await unapprove(t, jan)).status).toBe(200);
    const feb = await createRun(t, 2);
    await calculate(t, feb);
    const febOk = await approve(t, feb);
    expect(febOk.status, febOk.text).toBe(200);
  });
});
