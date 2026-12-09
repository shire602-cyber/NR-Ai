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
    expect(viaA.status).toBe(404);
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

const todayUae = () => new Date(Date.now() + 4 * 3600_000).toISOString().slice(0, 10);

/** Balance (debit - credit) of one account over posted entries dated on or before `asOf`. */
async function balAsOf(t: Tenant, code: string, asOf: string): Promise<number> {
  const rows = await h.sql<{ n: string }>(
    `SELECT COALESCE(SUM(ROUND(jl.debit*100) - ROUND(jl.credit*100)), 0)::bigint::text AS n
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND a.code = $2 AND je.date <= $3::date`,
    [t.company.id, code, asOf]
  );
  return Number(rows[0].n) / 100;
}

async function reversalDates(t: Tenant, source: string, id: string) {
  const rows = await h.sql<{ orig: string; rev: string }>(
    `SELECT to_char(o.date, 'YYYY-MM-DD') AS orig, to_char(r.date, 'YYYY-MM-DD') AS rev
       FROM journal_entries o JOIN journal_entries r ON r.id = o.reversed_by_entry_id
      WHERE o.company_id = $1 AND o.source = $2 AND o.source_id = $3`,
    [t.company.id, source, id]
  );
  return rows[0];
}

async function matchEntry(t: Tenant, entryId: string, status = "active") {
  const [gl] = await h.sql<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND code = '1010'`,
    [t.company.id]
  );
  const [bank] = await h.sql<{ id: string }>(
    `INSERT INTO bank_accounts (company_id, name_en, bank_name, currency, gl_account_id)
     VALUES ($1, 'T485 bank', 'Other', 'AED', $2) RETURNING id`,
    [t.company.id, gl.id]
  );
  const [line] = await h.sql<{ id: string }>(
    `INSERT INTO bank_transactions
       (company_id, bank_statement_account_id, bank_account_id, transaction_date, description, amount)
     VALUES ($1, $2, $3, '2026-11-05', 'T485 SETTLEMENT', -1) RETURNING id`,
    [t.company.id, bank.id, gl.id]
  );
  await h.sql(
    `INSERT INTO bank_transaction_matches
       (company_id, bank_transaction_id, match_group_id, target_type, journal_entry_id, status)
     VALUES ($1, $2, gen_random_uuid(), 'journal_entry', $3, $4)`,
    [t.company.id, line.id, entryId, status]
  );
}

async function entryOf(t: Tenant, source: string, id: string): Promise<string> {
  const [row] = await h.sql<{ id: string }>(
    `SELECT id FROM journal_entries WHERE company_id = $1 AND source = $2 AND source_id = $3`,
    [t.company.id, source, id]
  );
  return row.id;
}

describe("T-485 fix round 1", () => {
  it("reversal keeps the original date when its period is open (2036 as of the month-end)", async () => {
    const t = await h.createTenant({ name: "T485H" });
    const id = await settle(t, await newEmployee(t));
    expect((await reverse(t, id)).status).toBe(200);
    const d = await reversalDates(t, "payroll_settlement", id);
    expect(d).toEqual({ orig: "2026-10-31", rev: "2026-10-31" });
    expect(await balAsOf(t, "2036", "2026-10-31")).toBe(-50000);
    expect(await balAsOf(t, "2030", "2026-10-31")).toBe(0);
  });

  it("reversal is dated today when the original period is locked", async () => {
    const t = await h.createTenant({ name: "T485I" });
    const id = await settle(t, await newEmployee(t));
    await h.sql(
      `INSERT INTO month_end_close (company_id, period_end, status, lock_type, lock_scope)
       VALUES ($1, '2026-10-31', 'locked', 'hard', 'through')`,
      [t.company.id]
    );
    const r = await reverse(t, id);
    expect(r.status, r.text).toBe(200);
    const d = await reversalDates(t, "payroll_settlement", id);
    expect(d.orig).toBe("2026-10-31");
    expect(d.rev).toBe(todayUae());
    // The locked month-end still shows the settled state; today it is undone.
    expect(await balAsOf(t, "2036", "2026-10-31")).toBe(0);
    expect(await bal(t, "2036")).toBe(-50000);
  });

  it("409 SETTLEMENT_BANK_MATCHED when the payment journal is matched; nothing changes", async () => {
    const t = await h.createTenant({ name: "T485J" });
    const empId = await newEmployee(t);
    const id = await settle(t, empId);
    const pay = await t.as.post(`${base(t)}/payroll/settlements/${id}/pay`, {
      paymentAccountId: await accountId(t, "1010"),
      paymentDate: "2026-11-05",
    });
    expect(pay.status, pay.text).toBe(200);
    await matchEntry(t, await entryOf(t, "payroll_settlement_payment", id));
    const r = await reverse(t, id);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("SETTLEMENT_BANK_MATCHED");
    const [row] = await h.sql<{ status: string }>(
      `SELECT status FROM payroll_settlements WHERE id = $1`,
      [id]
    );
    expect(row.status).toBe("paid");
    expect((await employeeRow(empId)).status).toBe("terminated");
    const open = await h.sql(
      `SELECT 1 FROM journal_entries WHERE company_id = $1 AND reversed_by_entry_id IS NOT NULL`,
      [t.company.id]
    );
    expect(open.length).toBe(0);
  });

  it("paid at creation has no payment journal; a matched accrual journal blocks the reverse", async () => {
    const t = await h.createTenant({ name: "T485K" });
    const empId = await newEmployee(t);
    const id = await settle(t, empId, { paymentAccountId: await accountId(t, "1010") });
    const [row] = await h.sql<{ status: string; pje: string | null }>(
      `SELECT status, payment_journal_entry_id AS pje FROM payroll_settlements WHERE id = $1`,
      [id]
    );
    expect(row).toEqual({ status: "paid", pje: null });
    await matchEntry(t, await entryOf(t, "payroll_settlement", id), "pending");
    const blocked = await reverse(t, id);
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe("SETTLEMENT_BANK_MATCHED");
    expect((await employeeRow(empId)).status).toBe("terminated");
    await h.sql(`UPDATE bank_transaction_matches SET status = 'reversed' WHERE company_id = $1`, [
      t.company.id,
    ]);
    const cashBefore = await bal(t, "1010");
    const ok = await reverse(t, id);
    expect(ok.status, ok.text).toBe(200);
    expect(await bal(t, "1010")).toBeGreaterThan(cashBefore);
  });

  it("restores the prior employee status (inactive stays inactive)", async () => {
    const t = await h.createTenant({ name: "T485L" });
    const empId = await newEmployee(t);
    await h.sql(`UPDATE employees SET status = 'inactive' WHERE id = $1`, [empId]);
    const id = await settle(t, empId);
    expect((await employeeRow(empId)).status).toBe("terminated");
    expect((await reverse(t, id)).status).toBe(200);
    expect(await employeeRow(empId)).toEqual({ status: "inactive", td: null, tr: null });
  });
});
