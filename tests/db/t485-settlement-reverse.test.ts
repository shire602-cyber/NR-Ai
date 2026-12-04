/**
 * T-485: reverse an end-of-service settlement. The accrual journal (and, when paid, the payment
 * journal) is reversed, the settlement becomes `reversed` and the employee is active again.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

/** Debit minus credit of one account over posted entries, in AED. */
async function bal(t: Tenant, code: string): Promise<number> {
  const rows = await h.sql<{ n: string }>(
    `SELECT COALESCE(SUM(ROUND(jl.debit*100) - ROUND(jl.credit*100)), 0)::bigint::text AS n
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND a.code = $2`,
    [t.company.id, code]
  );
  return Number(rows[0].n) / 100;
}

async function accountId(t: Tenant, code: string): Promise<string> {
  const rows = await h.sql<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND code = $2`,
    [t.company.id, code]
  );
  return rows[0].id;
}

async function newEmployee(t: Tenant) {
  const emp = await t.as.post(`${base(t)}/employees`, {
    fullName: "Leaver",
    nationality: "IN",
    joinDate: "2021-01-01",
    basicSalary: "10000.00",
    openingGratuityProvision: "50000.00",
    openingGratuityAsOf: "2026-09-30",
  });
  expect(emp.status, emp.text).toBe(201);
  return emp.body.id as string;
}

async function settle(t: Tenant, employeeId: string, extra: Record<string, unknown> = {}) {
  const s = await t.as.post(`${base(t)}/payroll/settlements`, {
    employeeId,
    terminationDate: "2026-10-31",
    reason: "Resignation",
    ...extra,
  });
  expect(s.status, s.text).toBe(201);
  return s.body.id as string;
}

const reverse = (t: Tenant, id: string) =>
  t.as.post(`${base(t)}/payroll/settlements/${id}/reverse`, { reason: "Wrong date" });

async function employeeRow(id: string) {
  const [row] = await h.sql<{ status: string; td: string | null; tr: string | null }>(
    `SELECT status, termination_date::text AS td, termination_reason AS tr FROM employees WHERE id = $1`,
    [id]
  );
  return row;
}

describe("T-485 settlement reverse", () => {
  it("reverses an unpaid settlement, restores balances and lets the employee be settled again", async () => {
    const t = await h.createTenant({ name: "T485A" });
    const empId = await newEmployee(t);
    const before = { p2030: await bal(t, "2030"), g2036: await bal(t, "2036") };
    expect(before.g2036).toBe(-50000);

    const id = await settle(t, empId);
    expect(await bal(t, "2030")).not.toBe(before.p2030);
    expect((await employeeRow(empId)).status).toBe("terminated");

    const r = await reverse(t, id);
    expect(r.status, r.text).toBe(200);
    expect(r.body.status).toBe("reversed");
    expect(await bal(t, "2030")).toBe(before.p2030);
    expect(await bal(t, "2036")).toBe(before.g2036);
    expect(await employeeRow(empId)).toEqual({ status: "active", td: null, tr: null });

    const [je] = await h.sql<{ reversed_by_entry_id: string | null }>(
      `SELECT reversed_by_entry_id FROM journal_entries
        WHERE company_id = $1 AND source = 'payroll_settlement' AND source_id = $2`,
      [t.company.id, id]
    );
    expect(je.reversed_by_entry_id).toBeTruthy();
    const audits = await h.sql(
      `SELECT 1 FROM audit_logs WHERE company_id = $1 AND action = 'payroll.settlement_reversed'`,
      [t.company.id]
    );
    expect(audits.length).toBe(1);

    // A second settlement for the same employee now succeeds.
    const again = await t.as.post(`${base(t)}/payroll/settlements`, {
      employeeId: empId,
      terminationDate: "2026-11-15",
      reason: "Resignation (corrected date)",
    });
    expect(again.status, again.text).toBe(201);
  });

  it("reverses a paid settlement: cash restored and both journals reversed", async () => {
    const t = await h.createTenant({ name: "T485B" });
    const empId = await newEmployee(t);
    const cashCode = "1010";
    const cashBefore = await bal(t, cashCode);
    const id = await settle(t, empId);
    const pay = await t.as.post(`${base(t)}/payroll/settlements/${id}/pay`, {
      paymentAccountId: await accountId(t, cashCode),
      paymentDate: "2026-11-05",
    });
    expect(pay.status, pay.text).toBe(200);
    expect(await bal(t, cashCode)).toBeLessThan(cashBefore);

    const r = await reverse(t, id);
    expect(r.status, r.text).toBe(200);
    expect(await bal(t, cashCode)).toBe(cashBefore);
    expect(await bal(t, "2030")).toBe(0);
    expect(await bal(t, "2036")).toBe(-50000);
    const entries = await h.sql<{ source: string; reversed_by_entry_id: string | null }>(
      `SELECT source, reversed_by_entry_id FROM journal_entries
        WHERE company_id = $1 AND source IN ('payroll_settlement', 'payroll_settlement_payment')`,
      [t.company.id]
    );
    expect(entries.map((e) => e.source).sort()).toEqual([
      "payroll_settlement",
      "payroll_settlement_payment",
    ]);
    for (const e of entries) expect(e.reversed_by_entry_id).toBeTruthy();
    expect((await employeeRow(empId)).status).toBe("active");
  });

  it("a second reverse is a 409", async () => {
    const t = await h.createTenant({ name: "T485C" });
    const id = await settle(t, await newEmployee(t));
    expect((await reverse(t, id)).status).toBe(200);
    const again = await reverse(t, id);
    expect(again.status).toBe(409);
    expect(again.body.code).toBe("SETTLEMENT_REVERSED");
  });

  it("a locked period refuses the reversal and leaves everything as it was", async () => {
    const t = await h.createTenant({ name: "T485D" });
    const empId = await newEmployee(t);
    const id = await settle(t, empId);
    await h.sql(
      `INSERT INTO month_end_close (company_id, period_end, status, lock_type, lock_scope)
       VALUES ($1, '2099-12-31', 'locked', 'hard', 'through')`,
      [t.company.id]
    );
    const r = await reverse(t, id);
    expect(r.status, r.text).toBe(403);
    expect(r.body.code).toBe("PERIOD_LOCKED");
    const [row] = await h.sql<{ status: string }>(
      `SELECT status FROM payroll_settlements WHERE id = $1`,
      [id]
    );
    expect(row.status).toBe("posted");
    expect((await employeeRow(empId)).status).toBe("terminated");
  });

  it("another tenant gets 404", async () => {
    const a = await h.createTenant({ name: "T485E" });
    const b = await h.createTenant({ name: "T485F" });
    const id = await settle(a, await newEmployee(a));
    const r = await b.as.post(`${base(b)}/payroll/settlements/${id}/reverse`, { reason: "x" });
    expect(r.status).toBe(404);
    const viaA = await b.as.post(`${base(a)}/payroll/settlements/${id}/reverse`, { reason: "x" });
    expect([403, 404]).toContain(viaA.status);
    const missing = await a.as.post(
      `${base(a)}/payroll/settlements/00000000-0000-4000-8000-000000000000/reverse`,
      { reason: "x" }
    );
    expect(missing.status).toBe(404);
  });

  it("the employee role gets 403", async () => {
    const t = await h.createTenant({ name: "T485G" });
    const id = await settle(t, await newEmployee(t));
    await h.sql(`UPDATE company_users SET role = 'employee' WHERE company_id = $1`, [t.company.id]);
    const r = await reverse(t, id);
    expect(r.status).toBe(403);
    const [row] = await h.sql<{ status: string }>(
      `SELECT status FROM payroll_settlements WHERE id = $1`,
      [id]
    );
    expect(row.status).toBe("posted");
  });
});
