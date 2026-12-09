/**
 * T-593 / T-594 / T-599 payroll follow-ups from the T-564 review:
 * - T-593: a settlement reversed after a calculation (employee reactivated) makes the run stale;
 * - T-594: a terminate-without-settlement after a calculation makes the run stale;
 * - T-599: a recalculation rewrites the foreign net, department and pension fund of a preserved
 *   item (a), overtime is priced on the unprorated monthly basic (b), and a preserved item is
 *   deleted when its employee left before the period (d). (c) is the settlement provision read
 *   moving under the payroll lock (covered by every settlement test running with a one-connection
 *   pool, where a pool read inside the transaction would deadlock).
 * - T-762: the lock itself is asserted below: a settlement waits behind a held payroll lock.
 */
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function createEmployee(t: Tenant, body: Record<string, unknown>) {
  const emp = await t.as.post(`/api/companies/${t.company.id}/employees`, {
    nationality: "IN",
    basicSalary: "10000.00",
    ...body,
  });
  expect(emp.status, emp.text).toBe(201);
  return emp.body.id as string;
}

/** Long-service employee with an opening provision, so a January run needs no catch-up. */
async function longService(t: Tenant, fullName: string) {
  const id = await createEmployee(t, { fullName, joinDate: "2020-03-01" });
  const set = await t.as.patch(`/api/employees/${id}`, {
    openingGratuityProvision: "40000.00",
    openingGratuityAsOf: "2025-12-31",
  });
  expect(set.status, set.text).toBe(200);
  return id;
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

async function itemIds(t: Tenant, runId: string): Promise<string[]> {
  const rows = (await t.as.get(`/api/payroll-runs/${runId}/items`)).body as Array<{ id: string }>;
  return rows.map((r) => r.id);
}

async function itemRow(runId: string, employeeId: string) {
  const rows = await h.sql<Record<string, string | null>>(
    `SELECT basic_salary, overtime, overtime_hours, net_salary_foreign, exchange_rate, department,
            pension_fund, manually_edited
       FROM payroll_items WHERE payroll_run_id = $1 AND employee_id = $2`,
    [runId, employeeId]
  );
  return rows[0];
}

const terminate = (t: Tenant, employeeId: string, terminationDate: string) =>
  t.as.post(`/api/employees/${employeeId}/terminate`, { terminationDate, reason: "Resigned" });

describe("T-593 settlement reversed after calculation", () => {
  it("refuses approval until recalculation when a settlement was reversed after the calculation", async () => {
    const t = await h.createTenant({ name: "T593Reverse" });
    const employeeId = await longService(t, "Settled Then Back");
    const settle = await t.as.post(`/api/companies/${t.company.id}/payroll/settlements`, {
      employeeId,
      terminationDate: "2026-01-15",
      reason: "Resignation",
      noticeDaysInLieu: 0,
      leaveEncashmentDays: 0,
    });
    expect(settle.status, settle.text).toBe(201);
    const jan = await createRun(t, 1);
    // Calculated while settled: a prorated item with no accrual.
    await calculate(t, jan);
    const rev = await t.as.post(
      `/api/companies/${t.company.id}/payroll/settlements/${settle.body.id}/reverse`,
      { reason: "Wrong date" }
    );
    expect(rev.status, rev.text).toBe(200);

    const blocked = await approve(t, jan);
    expect(blocked.status, blocked.text).toBe(409);
    expect(blocked.body.code).toBe("PAYROLL_RECALCULATE_REQUIRED");

    await calculate(t, jan);
    // Full month again once the employee is active.
    expect(Number((await itemRow(jan, employeeId)).basic_salary)).toBeCloseTo(10000, 2);
    expect((await approve(t, jan)).status).toBe(200);
  });
});

describe("T-594 termination without settlement after calculation", () => {
  it("refuses approval until recalculation, then pays the prorated month", async () => {
    const t = await h.createTenant({ name: "T594Terminate" });
    const employeeId = await longService(t, "Leaves Mid Month");
    const jan = await createRun(t, 1);
    await calculate(t, jan);
    expect(Number((await itemRow(jan, employeeId)).basic_salary)).toBeCloseTo(10000, 2);

    expect((await terminate(t, employeeId, "2026-01-15")).status).toBe(200);
    const blocked = await approve(t, jan);
    expect(blocked.status, blocked.text).toBe(409);
    expect(blocked.body.code).toBe("PAYROLL_RECALCULATE_REQUIRED");

    await calculate(t, jan);
    expect(Number((await itemRow(jan, employeeId)).basic_salary)).toBeCloseTo((10000 * 15) / 31, 2);
    expect((await approve(t, jan)).status).toBe(200);
  });

  it("does not flag a termination that takes effect after the period end", async () => {
    const t = await h.createTenant({ name: "T594Future" });
    const employeeId = await longService(t, "Leaves Next Month");
    const jan = await createRun(t, 1);
    await calculate(t, jan);
    expect((await terminate(t, employeeId, "2026-02-10")).status).toBe(200);
    expect((await approve(t, jan)).status).toBe(200);
  });
});

describe("T-599 rebuild fields, overtime basis, left-the-period items", () => {
  it("(a) a recalculation rewrites the foreign net, department and pension fund of a preserved item", async () => {
    const t = await h.createTenant({ name: "T599Rebuild" });
    await h.sql(
      `INSERT INTO exchange_rates (company_id, base_currency, target_currency, rate, rate_type, date)
       VALUES ($1, 'USD', 'AED', 3.6725, 'spot', '2026-01-01')`,
      [t.company.id]
    );
    const employeeId = await createEmployee(t, {
      fullName: "Usd Leaver",
      nationality: "US",
      basicSalary: "1000.00",
      salaryCurrency: "USD",
      joinDate: "2025-01-01",
      openingGratuityProvision: "0.00",
    });
    const run = await createRun(t, 6);
    await calculate(t, run);
    expect((await itemRow(run, employeeId)).net_salary_foreign).toBe("1000.00");
    const [id] = await itemIds(t, run);
    expect((await t.as.patch(`/api/payroll-items/${id}`, { overtimeHours: 10 })).status).toBe(200);

    // A terminated employee cannot be patched, so change the department first.
    expect(
      (await t.as.patch(`/api/employees/${employeeId}`, { department: "Operations" })).status
    ).toBe(200);
    expect((await terminate(t, employeeId, "2026-06-15")).status).toBe(200);
    // Simulate a stale fund on the stored item: the rebuild must rewrite it like an insert.
    await h.sql(`UPDATE payroll_items SET pension_fund = 'adpf' WHERE id = $1`, [id]);
    await calculate(t, run);

    const after = await itemRow(run, employeeId);
    expect(after.manually_edited).toBe(true);
    expect(after.net_salary_foreign).toBe("500.00");
    expect(Number(after.exchange_rate)).toBeCloseTo(3.6725, 6);
    expect(after.department).toBe("Operations");
    expect(after.pension_fund).toBeNull();
  });

  it("(b) overtime in a prorated month is priced on the full monthly basic, in edit and rebuild", async () => {
    const t = await h.createTenant({ name: "T599Overtime" });
    const employeeId = await createEmployee(t, {
      fullName: "Joiner",
      joinDate: "2026-01-10",
    });
    const jan = await createRun(t, 1);
    await calculate(t, jan);
    const [id] = await itemIds(t, jan);
    // The fixed pay is prorated (22 of 31 days) ...
    expect(Number((await itemRow(jan, employeeId)).basic_salary)).toBeCloseTo((10000 * 22) / 31, 2);

    // ... but 10 overtime hours at 1.25 x (10,000 / 30 / 8) are paid on the full basic.
    const hoursPay = (10 * 1.25 * 10000) / 240;
    const edit = await t.as.patch(`/api/payroll-items/${id}`, { overtimeHours: 10 });
    expect(edit.status, edit.text).toBe(200);
    expect(Number((await itemRow(jan, employeeId)).overtime)).toBeCloseTo(hoursPay, 2);

    // A manual amount on top is kept apart from the hours-based part through a recalculation.
    expect((await t.as.patch(`/api/payroll-items/${id}`, { overtime: "100.00" })).status).toBe(200);
    expect(Number((await itemRow(jan, employeeId)).overtime)).toBeCloseTo(hoursPay + 100, 2);
    await calculate(t, jan);
    expect(Number((await itemRow(jan, employeeId)).overtime)).toBeCloseTo(hoursPay + 100, 2);
  });

  it("(d) a preserved item is deleted when its employee left before the period", async () => {
    const t = await h.createTenant({ name: "T599Gone" });
    const leaver = await longService(t, "Left Last Year");
    const stays = await createEmployee(t, { fullName: "Stays", joinDate: "2026-01-01" });
    const jan = await createRun(t, 1);
    await calculate(t, jan);
    const leaverItem = (
      await h.sql<{ id: string }>(
        `SELECT id FROM payroll_items WHERE payroll_run_id = $1 AND employee_id = $2`,
        [jan, leaver]
      )
    )[0].id;
    expect(
      (await t.as.patch(`/api/payroll-items/${leaverItem}`, { overtimeHours: 5 })).status
    ).toBe(200);
    expect((await itemRow(jan, leaver)).manually_edited).toBe(true);

    expect((await terminate(t, leaver, "2025-12-15")).status).toBe(200);
    await calculate(t, jan);

    expect(await itemRow(jan, leaver)).toBeUndefined();
    expect(await itemRow(jan, stays)).toBeDefined();
    expect((await approve(t, jan)).status).toBe(200);
  });
});

describe("T-762 settlement waits on the payroll advisory lock (T-599c)", () => {
  it("does not complete while another session holds the lock, and completes once it is released", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const t = await h.createTenant({ name: "T762Lock" });
    const employeeId = await longService(t, "Settles Under Lock");

    const holder = new pg.Client({ connectionString: h.databaseUrl });
    let settlement: ReturnType<Tenant["as"]["post"]> | undefined;
    let released = false;
    try {
      await holder.connect();
      // Same key as postSettlement's pg_advisory_xact_lock, taken at session level.
      const { rows } = await holder.query<{ pid: number }>(
        `SELECT pg_backend_pid() AS pid,
                pg_advisory_lock(hashtext('payroll-run:' || $1::text))`,
        [t.company.id]
      );
      const holderPid = rows[0].pid;

      let done = false;
      settlement = t.as.post(`/api/companies/${t.company.id}/payroll/settlements`, {
        employeeId,
        terminationDate: "2026-01-15",
        reason: "Resignation",
        noticeDaysInLieu: 0,
        leaveEncashmentDays: 0,
      });
      void settlement.then(
        () => (done = true),
        () => (done = true)
      );

      // It is waiting: some backend is blocked by the holder's pid ...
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
      // ... and the request has not completed, nor written a settlement.
      await new Promise((r) => setTimeout(r, 300));
      expect(done).toBe(false);
      const during = await h.sql<{ n: string }>(
        `SELECT count(*) AS n FROM payroll_settlements WHERE company_id = $1`,
        [t.company.id]
      );
      expect(Number(during[0].n)).toBe(0);

      await holder.query(`SELECT pg_advisory_unlock(hashtext('payroll-run:' || $1::text))`, [
        t.company.id,
      ]);
      released = true;
    } finally {
      if (!released) await holder.end().catch(() => undefined);
    }

    const result = await settlement!;
    expect(result.status, result.text).toBe(201);
    const after = await h.sql<{ n: string }>(
      `SELECT count(*) AS n FROM payroll_settlements WHERE company_id = $1`,
      [t.company.id]
    );
    expect(Number(after[0].n)).toBe(1);
    await holder.end().catch(() => undefined);
  });
});
