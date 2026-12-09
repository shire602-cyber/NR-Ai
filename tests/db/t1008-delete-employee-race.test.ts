/**
 * T-1008: deleting an employee is checked and executed under the company payroll advisory lock.
 * The FKs from payroll_items / payroll_settlements / leave_requests are ON DELETE RESTRICT, so the
 * old unlocked check-then-delete could only fail with a raw FK error, never orphan rows.
 */
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function createEmployee(t: Tenant, fullName: string) {
  const emp = await t.as.post(`/api/companies/${t.company.id}/employees`, {
    fullName,
    nationality: "IN",
    basicSalary: "10000.00",
    joinDate: "2020-03-01",
  });
  expect(emp.status, emp.text).toBe(201);
  return emp.body.id as string;
}

const count = async (id: string) =>
  Number(
    (await h.sql<{ n: string }>(`SELECT count(*) AS n FROM employees WHERE id = $1`, [id]))[0].n
  );

describe("T-1008 delete employee", () => {
  it("deletes an employee without history", async () => {
    const t = await h.createTenant({ name: "T1008Plain" });
    const id = await createEmployee(t, "No History");
    const res = await t.as.delete(`/api/employees/${id}`);
    expect(res.status, res.text).toBe(200);
    expect(await count(id)).toBe(0);
  });

  it("returns 409 EMPLOYEE_HAS_PAYROLL_HISTORY when payroll items exist", async () => {
    const t = await h.createTenant({ name: "T1008History" });
    const id = await createEmployee(t, "Has History");
    const run = await t.as.post(`/api/companies/${t.company.id}/payroll-runs`, {
      periodMonth: 1,
      periodYear: 2026,
    });
    expect(run.status, run.text).toBe(201);
    const calc = await t.as.post(`/api/payroll-runs/${run.body.id}/calculate`, {});
    expect(calc.status, calc.text).toBe(200);
    const res = await t.as.delete(`/api/employees/${id}`);
    expect(res.status, res.text).toBe(409);
    expect(res.text).toContain("EMPLOYEE_HAS_PAYROLL_HISTORY");
    expect(await count(id)).toBe(1);
  });

  it("waits behind a held payroll lock, then refuses once history was written", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const t = await h.createTenant({ name: "T1008Lock" });
    const id = await createEmployee(t, "Racing Employee");
    const holder = new pg.Client({ connectionString: h.databaseUrl });
    await holder.connect();
    try {
      const { rows } = await holder.query<{ pid: number }>(
        `SELECT pg_backend_pid() AS pid,
                pg_advisory_lock(hashtext('payroll-run:' || $1::text))`,
        [t.company.id]
      );
      const holderPid = rows[0].pid;
      let done = false;
      const del = t.as.delete(`/api/employees/${id}`);
      void del.then(
        () => (done = true),
        () => (done = true)
      );
      await vi.waitFor(
        async () => {
          const blocked = await h.sql(
            `SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
              AND $1::int = ANY(pg_blocking_pids(pid))`,
            [holderPid]
          );
          expect(blocked).toHaveLength(1);
        },
        { timeout: 8_000, interval: 25 }
      );
      await new Promise((r) => setTimeout(r, 300));
      expect(done).toBe(false);
      expect(await count(id)).toBe(1);

      // The "payroll run" writes history while holding the lock, then releases it.
      await holder.query(
        `INSERT INTO payroll_settlements (company_id, employee_id, termination_date, reason)
         VALUES ($1, $2, '2026-01-15', 'Resignation')`,
        [t.company.id, id]
      );
      await holder.query(`SELECT pg_advisory_unlock(hashtext('payroll-run:' || $1::text))`, [
        t.company.id,
      ]);
      const res = await del;
      expect(res.status, res.text).toBe(409);
      expect(await count(id)).toBe(1);
    } finally {
      await holder.end().catch(() => undefined);
    }
  });
});
