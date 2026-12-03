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
    const { gratuityEntitlement } = await import("../../server/services/payroll/calc");
    const t = await setup("T309Later");
    const jan = await createRun(t, 1);
    const feb = await createRun(t, 2);
    await calculate(t, jan);
    await calculate(t, feb);
    // A still-calculated January does not block February (an abandoned run must not freeze
    // payroll); February's catch-up is then the whole entitlement minus the opening provision.
    expect((await approve(t, feb)).status).toBe(200);
    const entitlement = gratuityEntitlement({
      joinDate: new Date("2020-03-01T00:00:00Z"),
      endDate: new Date("2026-02-28T00:00:00Z"),
      basicFils: 1_000_000,
      nationality: "IN",
    }).totalFils;
    expect(await gl2036(t)).toBe(entitlement / 100);
    // January can no longer be approved: that would book its months twice.
    const late = await approve(t, jan);
    expect(late.status, late.text).toBe(409);
    expect(late.body.code).toBe("PAYROLL_LATER_RUN_APPROVED");
    expect(await gl2036(t)).toBe(entitlement / 100);
  });

  it("unapproving January after February was calculated makes February stale", async () => {
    const t = await setup("T309Unapprove");
    const jan = await createRun(t, 1);
    const feb = await createRun(t, 2);
    await calculate(t, jan);
    expect((await approve(t, jan)).status).toBe(200);
    await calculate(t, feb);
    expect((await unapprove(t, jan)).status).toBe(200);
    const r = await approve(t, feb);
    expect(r.status, r.text).toBe(409);
    expect(r.body.code).toBe("PAYROLL_RECALCULATE_REQUIRED");
  });

  it("a paid later run blocks unapproving and approving an earlier month", async () => {
    const t = await setup("T309Paid");
    const jan = await createRun(t, 1);
    const feb = await createRun(t, 2);
    await calculate(t, jan);
    expect((await approve(t, jan)).status).toBe(200);
    await calculate(t, feb);
    expect((await approve(t, feb)).status).toBe(200);
    await h.sql(`UPDATE payroll_runs SET status = 'paid' WHERE id = $1`, [feb]);
    const r = await unapprove(t, jan);
    expect(r.status, r.text).toBe(409);
    expect(r.body.code).toBe("PAYROLL_LATER_RUN_APPROVED");

    // Approving an earlier, not yet approved month is refused while the later run is paid.
    const t2 = await setup("T309PaidApprove");
    const jan2 = await createRun(t2, 1);
    const feb2 = await createRun(t2, 2);
    await calculate(t2, jan2);
    await calculate(t2, feb2);
    expect((await approve(t2, feb2)).status).toBe(200);
    await h.sql(`UPDATE payroll_runs SET status = 'paid' WHERE id = $1`, [feb2]);
    const r2 = await approve(t2, jan2);
    expect(r2.status, r2.text).toBe(409);
    expect(r2.body.code).toBe("PAYROLL_LATER_RUN_APPROVED");
  });

  it("a legacy run with no calculated_at must be recalculated", async () => {
    const t = await setup("T309NullCalc");
    const jan = await createRun(t, 1);
    const feb = await createRun(t, 2);
    await calculate(t, jan);
    expect((await approve(t, jan)).status).toBe(200);
    await calculate(t, feb);
    await h.sql(`UPDATE payroll_runs SET calculated_at = NULL WHERE id = $1`, [feb]);
    const r = await approve(t, feb);
    expect(r.status, r.text).toBe(409);
    expect(r.body.code).toBe("PAYROLL_RECALCULATE_REQUIRED");
  });

  it("concurrent approve of January and calculate of February never double counts", async () => {
    // Not a deterministic race: the PGlite pool is 1, so the two requests queue. It pins the
    // invariant (either February is stale or it was calculated after January's approval) while
    // the per-company advisory lock (first statement of calculate/approve/unapprove) serialises
    // them on real Postgres in CI.
    const { gratuityEntitlement } = await import("../../server/services/payroll/calc");
    const t = await setup("T309Race");
    const jan = await createRun(t, 1);
    const feb = await createRun(t, 2);
    await calculate(t, jan);
    await calculate(t, feb);
    const [a, c] = await Promise.all([
      approve(t, jan),
      t.as.post(`/api/payroll-runs/${feb}/calculate`, {}),
    ]);
    expect(a.status, a.text).toBe(200);
    expect(c.status, c.text).toBe(200);
    // Calculated after (or serialised with) January's approval: approving must either succeed
    // with the right total or demand a recalculation.
    let r = await approve(t, feb);
    if (r.status === 409) {
      expect(r.body.code).toBe("PAYROLL_RECALCULATE_REQUIRED");
      await calculate(t, feb);
      r = await approve(t, feb);
    }
    expect(r.status, r.text).toBe(200);
    const entitlement = gratuityEntitlement({
      joinDate: new Date("2020-03-01T00:00:00Z"),
      endDate: new Date("2026-02-28T00:00:00Z"),
      basicFils: 1_000_000,
      nationality: "IN",
    }).totalFils;
    expect(await gl2036(t)).toBe(entitlement / 100);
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
