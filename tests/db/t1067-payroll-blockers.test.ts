/**
 * T-1067: payroll launch blockers found by the launch audit, each pinned by a behaviour test.
 *  1. final settlement of a foreign-currency employee converts salary to base currency
 *  2. unpaid leave of a joiner is priced on the contractual monthly basic
 *  3. unpaying a run / reversing a pension payment matched to a bank line is refused (409)
 *  4. unapproving a run whose gratuity a final settlement released is refused (409)
 *  5. opening gratuity edited back to an earlier amount posts a new adjustment
 *  6. deleting an employee reverses their booked opening gratuity through the ledger
 *  7. the approver role can unapprove / unpay (central RBAC matches the handler)
 *  8. payslip emails are company scoped and sensitive in the outbox
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

/** Debit minus credit of one account over posted entries, in fils. */
async function bal(t: Tenant, code: string): Promise<number> {
  const rows = await h.sql<{ n: string }>(
    `SELECT COALESCE(SUM(ROUND(jl.debit*100) - ROUND(jl.credit*100)), 0)::bigint::text AS n
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND a.code = $2`,
    [t.company.id, code]
  );
  return Number(rows[0].n);
}

async function employee(t: Tenant, body: Record<string, unknown>): Promise<string> {
  const r = await t.as.post(`${base(t)}/employees`, {
    nationality: "IN",
    joinDate: "2024-01-01",
    openingGratuityProvision: "0.00",
    ...body,
  });
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
}

async function run(t: Tenant, month: number): Promise<string> {
  const r = await t.as.post(`${base(t)}/payroll-runs`, { periodMonth: month, periodYear: 2026 });
  expect(r.status, r.text).toBe(201);
  const calc = await t.as.post(`/api/payroll-runs/${r.body.id}/calculate`, {});
  expect(calc.status, calc.text).toBe(200);
  return r.body.id as string;
}

async function addMember(t: Tenant, name: string, role: string) {
  const member = await h.createSecondTenant({ name });
  await h.sql(`INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, $3)`, [
    t.company.id,
    member.user.id,
    role,
  ]);
  return member;
}

/** Matches a posted journal entry to a bank statement line (as bank reconciliation does). */
async function matchEntry(t: Tenant, entryId: string) {
  const gl = await accountByCode(t, "1020");
  const [bank] = await h.sql<{ id: string }>(
    `INSERT INTO bank_accounts (company_id, name_en, bank_name, currency, gl_account_id)
     VALUES ($1, 'T1067 bank', 'Other', 'AED', $2) RETURNING id`,
    [t.company.id, gl.id]
  );
  const [line] = await h.sql<{ id: string }>(
    `INSERT INTO bank_transactions
       (company_id, bank_statement_account_id, bank_account_id, transaction_date, description, amount)
     VALUES ($1, $2, $3, '2026-10-05', 'T1067 PAYMENT', -1) RETURNING id`,
    [t.company.id, bank.id, gl.id]
  );
  await h.sql(
    `INSERT INTO bank_transaction_matches
       (company_id, bank_transaction_id, match_group_id, target_type, journal_entry_id, status)
     VALUES ($1, $2, gen_random_uuid(), 'journal_entry', $3, 'active')`,
    [t.company.id, line.id, entryId]
  );
}

describe("T-1067 item 1: foreign-currency final settlement", () => {
  it("a USD salary settles on its AED equivalent, the same as an AED employee", async () => {
    const t = await h.createTenant({ name: "T1067Fx" });
    await h.sql(
      `INSERT INTO exchange_rates (company_id, base_currency, target_currency, rate, rate_type, date)
       VALUES ($1, 'USD', 'AED', 3.6725, 'spot', '2026-01-01')`,
      [t.company.id]
    );
    const usd = await employee(t, {
      fullName: "Usd Leaver",
      basicSalary: "10000.00",
      salaryCurrency: "USD",
    });
    const aed = await employee(t, { fullName: "Aed Leaver", basicSalary: "36725.00" });
    const body = (employeeId: string) => ({
      employeeId,
      terminationDate: "2026-10-31",
      reason: "Resignation",
      leaveEncashmentDays: 0,
      noticeDaysInLieu: 30,
    });
    const pu = await t.as.post(`${base(t)}/payroll/settlements/preview`, body(usd));
    const pa = await t.as.post(`${base(t)}/payroll/settlements/preview`, body(aed));
    expect(pu.status, pu.text).toBe(200);
    expect(pa.status, pa.text).toBe(200);
    expect(pu.body.gratuity).toBe(pa.body.gratuity);
    expect(pu.body.noticePay).toBe(pa.body.noticePay);
    expect(pu.body.net).toBe(pa.body.net);
    expect(Number(pu.body.gratuity)).toBeGreaterThan(36725);
    // The rate used is shown (and kept in the breakdown), not dropped.
    expect(pu.body.fx).toMatchObject({
      currency: "USD",
      baseCurrency: "AED",
      rate: "3.672500",
      rateDate: "2026-01-01",
    });
    expect(typeof pu.body.fx.stale).toBe("boolean");
    expect(pa.body.fx).toBeNull();

    // The advisory gratuity calculator converts the same way.
    const gcUsd = await t.as.post(`${base(t)}/payroll/gratuity-calculator`, {
      employeeId: usd,
      terminationDate: "2026-10-31",
    });
    const gcAed = await t.as.post(`${base(t)}/payroll/gratuity-calculator`, {
      employeeId: aed,
      terminationDate: "2026-10-31",
    });
    expect(gcUsd.status, gcUsd.text).toBe(200);
    expect(gcUsd.body.basicSalary).toBe(36725);
    expect(gcUsd.body.totalGratuity).toBe(gcAed.body.totalGratuity);
    expect(gcUsd.body.fx.rate).toBe("3.672500");

    const posted = await t.as.post(`${base(t)}/payroll/settlements`, body(usd));
    expect(posted.status, posted.text).toBe(201);
    expect(posted.body.net).toBe(pa.body.net);
    const [stored] = await h.sql<{ breakdown: { fx?: { rate: string } } }>(
      `SELECT breakdown FROM payroll_settlements WHERE id = $1`,
      [posted.body.id]
    );
    expect(stored.breakdown.fx?.rate).toBe("3.672500");
    // The expense is the AED gratuity plus notice pay, not a negative "release".
    expect(await bal(t, "5028")).toBeGreaterThan(0);
  });
});

describe("T-1067 item 2: unpaid leave of a joiner", () => {
  it("is priced on the contractual monthly basic, not the prorated pay", async () => {
    const t = await h.createTenant({ name: "T1067Leave" });
    const id = await employee(t, {
      fullName: "Late Joiner",
      basicSalary: "10000.00",
      joinDate: "2026-01-16",
    });
    await h.sql(
      `INSERT INTO leave_requests (company_id, employee_id, leave_type_id, start_date, end_date, days, status)
       SELECT $1, $2, id, '2026-01-20', '2026-01-24', 5, 'approved' FROM leave_types
        WHERE company_id = $1 AND code = 'unpaid' LIMIT 1`,
      [t.company.id, id]
    );
    const runId = await run(t, 1);
    const [item] = await h.sql<{ basic_salary: string; unpaid_leave_deduction: string }>(
      `SELECT basic_salary, unpaid_leave_deduction FROM payroll_items WHERE payroll_run_id = $1`,
      [runId]
    );
    // 16 of 31 days employed; 5 unpaid days = 5/30 of the full AED 10,000 (not of the prorated pay).
    expect(item.basic_salary).toBe("5161.29");
    expect(item.unpaid_leave_deduction).toBe("1666.67");

    // Editing the item keeps pricing on the stored monthly basic.
    const [row] = await h.sql<{ id: string }>(
      `SELECT id FROM payroll_items WHERE payroll_run_id = $1`,
      [runId]
    );
    const edit = await t.as.patch(`/api/payroll-items/${row.id}`, { unpaidLeaveDays: 3 });
    expect(edit.status, edit.text).toBe(200);
    expect(edit.body.unpaid_leave_deduction).toBe("1000.00");
  });
});

describe("T-1067 item 2b: leave counts only while employed", () => {
  async function leave(t: Tenant, id: string, start: string, end: string, days: number) {
    await h.sql(
      `INSERT INTO leave_requests (company_id, employee_id, leave_type_id, start_date, end_date, days, status)
       SELECT $1, $2, id, $3::date, $4::date, $5, 'approved' FROM leave_types
        WHERE company_id = $1 AND code = 'unpaid' LIMIT 1`,
      [t.company.id, id, start, end, days]
    );
  }
  async function item(runId: string) {
    const [row] = await h.sql<{
      unpaid_leave_days: string;
      unpaid_leave_deduction: string;
      net_salary: string;
    }>(
      `SELECT unpaid_leave_days, unpaid_leave_deduction, net_salary FROM payroll_items
        WHERE payroll_run_id = $1`,
      [runId]
    );
    return row;
  }

  it("a leaver on unpaid leave 16-31 Jan, terminated 20 Jan, loses only the 5 employed days", async () => {
    const t = await h.createTenant({ name: "T1067Leaver" });
    const id = await employee(t, { fullName: "Leaver", basicSalary: "10000.00" });
    await h.sql(
      `UPDATE employees SET status = 'terminated', termination_date = '2026-01-20' WHERE id = $1`,
      [id]
    );
    await leave(t, id, "2026-01-16", "2026-01-31", 16);
    const row = await item(await run(t, 1));
    expect(Number(row.unpaid_leave_days)).toBe(5);
    expect(row.unpaid_leave_deduction).toBe("1666.67");
    expect(row.net_salary).toBe("4784.94");
  });

  it("a joiner whose leave starts before joining is deducted only from the join date", async () => {
    const t = await h.createTenant({ name: "T1067JoinLeave" });
    const id = await employee(t, {
      fullName: "Joiner",
      basicSalary: "10000.00",
      joinDate: "2026-01-16",
    });
    await leave(t, id, "2026-01-10", "2026-01-20", 11);
    const row = await item(await run(t, 1));
    expect(Number(row.unpaid_leave_days)).toBe(5);
    expect(row.unpaid_leave_deduction).toBe("1666.67");
  });

  it("a full month is unchanged", async () => {
    const t = await h.createTenant({ name: "T1067FullMonth" });
    const id = await employee(t, { fullName: "Steady", basicSalary: "10000.00" });
    await leave(t, id, "2026-01-12", "2026-01-16", 5);
    const row = await item(await run(t, 1));
    expect(Number(row.unpaid_leave_days)).toBe(5);
    expect(row.unpaid_leave_deduction).toBe("1666.67");
    expect(row.net_salary).toBe("8333.33");
  });
});

describe("T-1067 item 3: bank-matched payroll payments", () => {
  it("unpay of a salary payment matched to a bank line is a 409 and changes nothing", async () => {
    const t = await h.createTenant({ name: "T1067Unpay" });
    await employee(t, { fullName: "Paid Person", basicSalary: "5000.00" });
    const runId = await run(t, 9);
    expect((await t.as.post(`/api/payroll-runs/${runId}/approve`, {})).status).toBe(200);
    const cash = await accountByCode(t, "1020");
    const pay = await t.as.post(`/api/payroll-runs/${runId}/pay`, {
      paymentAccountId: cash.id,
      paymentDate: "2026-09-30",
    });
    expect(pay.status, pay.text).toBe(200);
    const [entry] = await h.sql<{ id: string }>(
      `SELECT id FROM journal_entries WHERE company_id = $1 AND source = 'payroll_payment' AND source_id = $2`,
      [t.company.id, runId]
    );
    await matchEntry(t, entry.id);
    const blocked = await t.as.post(`/api/payroll-runs/${runId}/unpay`, { reason: "Wrong bank" });
    expect(blocked.status, blocked.text).toBe(409);
    expect(blocked.body.code).toBe("PAYMENT_BANK_MATCHED");
    const [state] = await h.sql<{ status: string }>(
      `SELECT status FROM payroll_runs WHERE id = $1`,
      [runId]
    );
    expect(state.status).toBe("paid");
    const reversed = await h.sql(
      `SELECT 1 FROM journal_entries WHERE id = $1 AND reversed_by_entry_id IS NOT NULL`,
      [entry.id]
    );
    expect(reversed.length).toBe(0);

    await h.sql(`UPDATE bank_transaction_matches SET status = 'reversed' WHERE company_id = $1`, [
      t.company.id,
    ]);
    const ok = await t.as.post(`/api/payroll-runs/${runId}/unpay`, { reason: "Wrong bank" });
    expect(ok.status, ok.text).toBe(200);
  });

  it("reversing a pension payment matched to a bank line is a 409", async () => {
    const t = await h.createTenant({ name: "T1067Pension" });
    await employee(t, {
      fullName: "Pension Member",
      nationality: "AE",
      basicSalary: "20000.00",
      housingAllowance: "5000.00",
    });
    const runId = await run(t, 9);
    expect((await t.as.post(`/api/payroll-runs/${runId}/approve`, {})).status).toBe(200);
    const bank = await accountByCode(t, "1020");
    const paid = await t.as.post(`${base(t)}/payroll/pension-payments`, {
      fund: "gpssa",
      amount: "4375.00",
      paymentDate: "2026-10-10",
      paymentAccountId: bank.id,
      periodYear: 2026,
      periodMonth: 9,
    });
    expect(paid.status, paid.text).toBe(201);
    await matchEntry(t, paid.body.journal_entry_id as string);
    const before2032 = await bal(t, "2032");
    const blocked = await t.as.post(`${base(t)}/payroll/pension-payments/${paid.body.id}/reverse`, {
      reason: "Paid twice",
    });
    expect(blocked.status, blocked.text).toBe(409);
    expect(blocked.body.code).toBe("PAYMENT_BANK_MATCHED");
    expect(await bal(t, "2032")).toBe(before2032);
    const [row] = await h.sql<{ status: string }>(
      `SELECT status FROM payroll_pension_payments WHERE id = $1`,
      [paid.body.id]
    );
    expect(row.status).toBe("posted");

    await h.sql(`UPDATE bank_transaction_matches SET status = 'reversed' WHERE company_id = $1`, [
      t.company.id,
    ]);
    const ok = await t.as.post(`${base(t)}/payroll/pension-payments/${paid.body.id}/reverse`, {
      reason: "Paid twice",
    });
    expect(ok.status, ok.text).toBe(200);
  });
});

describe("T-1067 item 4: unapprove after a final settlement", () => {
  it("is refused until the settlement is reversed, so 2036 never goes negative", async () => {
    const t = await h.createTenant({ name: "T1067Unapprove" });
    const id = await employee(t, {
      fullName: "Long Service",
      basicSalary: "10000.00",
      joinDate: "2020-03-01",
      openingGratuityProvision: "30000.00",
      openingGratuityAsOf: "2025-12-31",
    });
    const runId = await run(t, 1);
    const [item] = await h.sql<{ gratuity_accrual: string }>(
      `SELECT gratuity_accrual FROM payroll_items WHERE payroll_run_id = $1`,
      [runId]
    );
    expect(Number(item.gratuity_accrual)).toBeGreaterThan(0);
    expect((await t.as.post(`/api/payroll-runs/${runId}/approve`, {})).status).toBe(200);
    const settled = await t.as.post(`${base(t)}/payroll/settlements`, {
      employeeId: id,
      terminationDate: "2026-01-31",
      reason: "Resignation",
      leaveEncashmentDays: 0,
    });
    expect(settled.status, settled.text).toBe(201);
    const provisionAfter = await bal(t, "2036");

    const blocked = await t.as.post(`/api/payroll-runs/${runId}/unapprove`, { reason: "Redo" });
    expect(blocked.status, blocked.text).toBe(409);
    expect(blocked.body.code).toBe("PAYROLL_RUN_SETTLED_GRATUITY");
    expect(await bal(t, "2036")).toBe(provisionAfter);
    expect(provisionAfter).toBeLessThanOrEqual(0);

    const rev = await t.as.post(`${base(t)}/payroll/settlements/${settled.body.id}/reverse`, {
      reason: "Redo",
    });
    expect(rev.status, rev.text).toBe(200);
    const ok = await t.as.post(`/api/payroll-runs/${runId}/unapprove`, { reason: "Redo" });
    expect(ok.status, ok.text).toBe(200);
    expect(await bal(t, "2036")).toBeLessThanOrEqual(0);
  });
});

describe("T-1067 item 5: opening gratuity edited back to an earlier amount", () => {
  it("posts a new adjustment instead of replaying the first entry", async () => {
    const t = await h.createTenant({ name: "T1067OpenKey" });
    const id = await employee(t, {
      fullName: "Opening",
      basicSalary: "5000.00",
      openingGratuityProvision: "5000.00",
      openingGratuityAsOf: "2026-01-31",
    });
    expect(await bal(t, "2036")).toBe(-500000);
    const set = async (v: string) => {
      const r = await t.as.patch(`/api/employees/${id}`, {
        openingGratuityProvision: v,
        openingGratuityAsOf: "2026-01-31",
      });
      expect(r.status, r.text).toBe(200);
    };
    await set("0.00");
    expect(await bal(t, "2036")).toBe(0);
    await set("5000.00");
    expect(await bal(t, "2036")).toBe(-500000);
    await set("6000.00");
    expect(await bal(t, "2036")).toBe(-600000);
    await set("5000.00");
    await set("6000.00");
    expect(await bal(t, "2036")).toBe(-600000);
    expect(await bal(t, "3040")).toBe(600000);
  });
});

describe("T-1067 item 6: deleting an employee with an opening gratuity", () => {
  it("reverses the booked provision through the ledger", async () => {
    const t = await h.createTenant({ name: "T1067Delete" });
    const id = await employee(t, {
      fullName: "Mistake",
      basicSalary: "5000.00",
      openingGratuityProvision: "10000.00",
      openingGratuityAsOf: "2026-01-31",
    });
    expect(await bal(t, "2036")).toBe(-1_000_000);
    const del = await t.as.delete(`/api/employees/${id}`);
    expect(del.status, del.text).toBe(200);
    expect(await bal(t, "2036")).toBe(0);
    expect(await bal(t, "3040")).toBe(0);
    // History is kept: the original entry stays posted beside its adjustment.
    const entries = await h.sql(
      `SELECT 1 FROM journal_entries WHERE company_id = $1 AND source = 'opening_balance'`,
      [t.company.id]
    );
    expect(entries.length).toBe(2);
  });
});

describe("T-1067 item 6b: opening period locked", () => {
  it("explains why the delete failed and keeps the employee", async () => {
    const t = await h.createTenant({ name: "T1067DeleteLocked" });
    const id = await employee(t, {
      fullName: "Locked",
      basicSalary: "5000.00",
      openingGratuityProvision: "10000.00",
      openingGratuityAsOf: "2026-01-31",
    });
    await h.sql(
      `INSERT INTO month_end_close (company_id, period_end, status, lock_type, lock_scope)
       VALUES ($1, '2026-01-31', 'locked', 'hard', 'through')`,
      [t.company.id]
    );
    const del = await t.as.delete(`/api/employees/${id}`);
    expect(del.status, del.text).toBe(409);
    expect(del.body.code).toBe("EMPLOYEE_OPENING_PERIOD_LOCKED");
    const rows = await h.sql(`SELECT 1 FROM employees WHERE id = $1`, [id]);
    expect(rows.length).toBe(1);
    expect(await bal(t, "2036")).toBe(-1_000_000);
  });
});

describe("T-1067 item 7: who may reverse a payroll run", () => {
  it("the approver can unpay and unapprove; the accountant is still refused", async () => {
    const t = await h.createTenant({ name: "T1067Rbac" });
    const approver = await addMember(t, "T1067Approver", "approver");
    const accountant = await addMember(t, "T1067Accountant", "accountant");
    await employee(t, { fullName: "Rbac Person", basicSalary: "5000.00" });
    const runId = await run(t, 9);
    expect((await approver.as.post(`/api/payroll-runs/${runId}/approve`, {})).status).toBe(200);
    const cash = await accountByCode(t, "1020");
    expect(
      (
        await t.as.post(`/api/payroll-runs/${runId}/pay`, {
          paymentAccountId: cash.id,
          paymentDate: "2026-09-30",
        })
      ).status
    ).toBe(200);

    const denied = await accountant.as.post(`/api/payroll-runs/${runId}/unpay`, { reason: "No" });
    expect(denied.status).toBe(403);
    const unpay = await approver.as.post(`/api/payroll-runs/${runId}/unpay`, { reason: "Redo" });
    expect(unpay.status, unpay.text).toBe(200);
    const deniedAgain = await accountant.as.post(`/api/payroll-runs/${runId}/unapprove`, {
      reason: "No",
    });
    expect(deniedAgain.status).toBe(403);
    const unapprove = await approver.as.post(`/api/payroll-runs/${runId}/unapprove`, {
      reason: "Redo",
    });
    expect(unapprove.status, unapprove.text).toBe(200);
  });
});

describe("T-1067 item 8: payslip emails in the outbox", () => {
  it("are scoped to the company and stored as sensitive", async () => {
    const t = await h.createTenant({ name: "T1067Payslip" });
    await employee(t, {
      fullName: "Mail Person",
      basicSalary: "5000.00",
      email: "mail.person@example.com",
    });
    const runId = await run(t, 9);
    expect((await t.as.post(`/api/payroll-runs/${runId}/approve`, {})).status).toBe(200);
    const mail = await t.as.post(`/api/payroll-runs/${runId}/payslips/email`, {});
    expect(mail.status, mail.text).toBe(200);
    const rows = await h.sql<{
      company_id: string | null;
      category: string;
      sensitive: boolean;
      related_entity_type: string | null;
      html: string | null;
    }>(
      `SELECT company_id, category, sensitive, related_entity_type, html FROM email_outbox
        WHERE to_address = 'mail.person@example.com'`
    );
    expect(rows.length).toBe(1);
    expect(rows[0].company_id).toBe(t.company.id);
    expect(rows[0].category).toBe("payslip");
    expect(rows[0].sensitive).toBe(true);
    expect(rows[0].related_entity_type).toBe("payroll_item");
    // No provider in the harness: a sensitive row never rests with its live link.
    expect(rows[0].html).toBeNull();
  });
});
