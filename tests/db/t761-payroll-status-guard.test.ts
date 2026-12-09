/**
 * T-761: an employee set inactive or archived after a payroll run was calculated still has a
 * full-month item in it, so approval is refused (PAYROLL_RECALCULATE_REQUIRED) until the run is
 * recalculated. A status change before the calculation, a reactivation, or an unknown (NULL)
 * change time never blocks. The status writes take the company payroll lock like a calculation.
 */
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function createEmployee(t: Tenant, fullName: string) {
  const emp = await t.as.post(`/api/companies/${t.company.id}/employees`, {
    fullName,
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
  return emp.body.id as string;
}

/** A tenant with two long-service employees: the one under test and one that stays active. */
async function setup(name: string) {
  const t = await h.createTenant({ name });
  const employeeId = await createEmployee(t, "Status Guard");
  const otherId = await createEmployee(t, "Stays Active");
  return { t, employeeId, otherId };
}

async function createRun(t: Tenant) {
  const r = await t.as.post(`/api/companies/${t.company.id}/payroll-runs`, {
    periodMonth: 1,
    periodYear: 2026,
  });
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
}

async function calculate(t: Tenant, run: string) {
  const calc = await t.as.post(`/api/payroll-runs/${run}/calculate`, {});
  expect(calc.status, calc.text).toBe(200);
}

async function calculatedRun(t: Tenant) {
  const run = await createRun(t);
  await calculate(t, run);
  return run;
}

const approve = (t: Tenant, id: string) => t.as.post(`/api/payroll-runs/${id}/approve`, {});
const setStatus = (t: Tenant, id: string, status: "active" | "inactive") =>
  t.as.patch(`/api/employees/${id}`, { status });

async function hasItem(runId: string, employeeId: string) {
  const rows = await h.sql(
    `SELECT 1 FROM payroll_items WHERE payroll_run_id = $1 AND employee_id = $2`,
    [runId, employeeId]
  );
  return rows.length > 0;
}

describe("T-761 payroll approve guard for a deactivated employee", () => {
  it("blocks approval when the employee was set inactive after calculation", async () => {
    const { t, employeeId } = await setup("T761Inactive");
    const run = await calculatedRun(t);
    expect((await setStatus(t, employeeId, "inactive")).status).toBe(200);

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

  it("recovers: 409, recalculate drops the deactivated employee's item, then approval succeeds", async () => {
    const { t, employeeId, otherId } = await setup("T761Recover");
    const run = await calculatedRun(t);
    expect(await hasItem(run, employeeId)).toBe(true);
    expect((await setStatus(t, employeeId, "inactive")).status).toBe(200);
    expect((await approve(t, run)).status).toBe(409);

    await calculate(t, run);
    expect(await hasItem(run, employeeId)).toBe(false);
    expect(await hasItem(run, otherId)).toBe(true);
    const ok = await approve(t, run);
    expect(ok.status, ok.text).toBe(200);
  });

  it("does not block when the status changed before the calculation", async () => {
    const { t, employeeId, otherId } = await setup("T761Before");
    expect((await setStatus(t, employeeId, "inactive")).status).toBe(200);
    const run = await calculatedRun(t);
    expect(await hasItem(run, employeeId)).toBe(false);
    expect(await hasItem(run, otherId)).toBe(true);
    const ok = await approve(t, run);
    expect(ok.status, ok.text).toBe(200);
  });

  it("does not block an employee deactivated and then reactivated before approval", async () => {
    const { t, employeeId } = await setup("T761Reactivated");
    const run = await calculatedRun(t);
    expect((await setStatus(t, employeeId, "inactive")).status).toBe(200);
    expect((await setStatus(t, employeeId, "active")).status).toBe(200);
    // The reactivation stamps the change time, but the employee is active again, so the item
    // (a full month for an active employee) is correct and approval proceeds.
    const ok = await approve(t, run);
    expect(ok.status, ok.text).toBe(200);
  });

  it("does not block when the change time is unknown (NULL)", async () => {
    const { t, employeeId } = await setup("T761Null");
    const run = await calculatedRun(t);
    expect((await setStatus(t, employeeId, "inactive")).status).toBe(200);
    await h.sql(`UPDATE employees SET status_changed_at = NULL WHERE id = $1`, [employeeId]);
    const ok = await approve(t, run);
    expect(ok.status, ok.text).toBe(200);
  });
});

describe("T-761 status writes wait on the payroll advisory lock", () => {
  it("a status PATCH and an archive wait while another session holds the lock", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const { t, employeeId, otherId } = await setup("T761Lock");

    const holder = new pg.Client({ connectionString: h.databaseUrl });
    try {
      await holder.connect();
      const { rows } = await holder.query<{ pid: number }>(
        `SELECT pg_backend_pid() AS pid,
                pg_advisory_lock(hashtext('payroll-run:' || $1::text))`,
        [t.company.id]
      );
      const holderPid = rows[0].pid;

      let patched = false;
      let archived = false;
      const patch = setStatus(t, employeeId, "inactive");
      const archive = t.as.post(`/api/employees/${otherId}/archive`, {});
      void patch.then(() => (patched = true));
      void archive.then(() => (archived = true));

      await vi.waitFor(
        async () => {
          const blocked = await h.sql(
            `SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
              AND $1::int = ANY(pg_blocking_pids(pid))`,
            [holderPid]
          );
          expect(blocked.length).toBe(2);
        },
        { timeout: 8_000, interval: 25 }
      );
      await new Promise((r) => setTimeout(r, 300));
      expect(patched).toBe(false);
      expect(archived).toBe(false);
      const during = await h.sql<{ status: string }>(
        `SELECT status FROM employees WHERE id = ANY($1::uuid[])`,
        [[employeeId, otherId]]
      );
      expect(during.every((r) => r.status === "active")).toBe(true);

      await holder.query(`SELECT pg_advisory_unlock(hashtext('payroll-run:' || $1::text))`, [
        t.company.id,
      ]);
      expect((await patch).status).toBe(200);
      expect((await archive).status).toBe(200);
    } finally {
      await holder.end();
    }
  });
});
