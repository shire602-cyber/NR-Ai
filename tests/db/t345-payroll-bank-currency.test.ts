/**
 * T-345: payroll payments (salary run, final settlement, pension remittance) refuse a bank account
 * whose currency is not the company base currency. A base-currency bank and a cash account with
 * no bank row still pay.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();

async function glAccount(t: Tenant, code: string, name: string): Promise<string> {
  const rows = await h.sql<{ id: string }>(
    `INSERT INTO accounts (company_id, code, name_en, type, sub_type, is_active)
     VALUES ($1, $2, $3, 'asset', 'bank', true) RETURNING id`,
    [t.company.id, code, name]
  );
  return rows[0].id;
}

async function linkBank(t: Tenant, glId: string, currency: string): Promise<void> {
  await h.sql(
    `INSERT INTO bank_accounts (company_id, name_en, bank_name, currency, gl_account_id)
     VALUES ($1, $2, 'FAB', $3, $4)`,
    [t.company.id, `${currency} Current`, currency, glId]
  );
}

async function approvedRun(t: Tenant, month: number): Promise<string> {
  const base = `/api/companies/${t.company.id}`;
  const emp = await t.as.post(`${base}/employees`, {
    fullName: "Currency Check",
    nationality: "IN",
    joinDate: "2024-01-01",
    basicSalary: "5000.00",
    openingGratuityProvision: "0.00",
  });
  expect(emp.status, emp.text).toBe(201);
  const run = await t.as.post(`${base}/payroll-runs`, { periodMonth: month, periodYear: 2026 });
  expect(run.status, run.text).toBeLessThan(300);
  expect((await t.as.post(`/api/payroll-runs/${run.body.id}/calculate`, {})).status).toBe(200);
  expect((await t.as.post(`/api/payroll-runs/${run.body.id}/approve`, {})).status).toBe(200);
  return run.body.id;
}

async function paymentEntries(t: Tenant): Promise<number> {
  const rows = await h.sql<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM journal_entries
      WHERE company_id = $1 AND source = 'payroll_payment'`,
    [t.company.id]
  );
  return Number(rows[0].n);
}

describe("[T-345] payroll payment account currency", () => {
  it("run payment: USD bank refused, AED bank and unlinked cash succeed", async () => {
    const t = await h.createTenant({ name: "T345Run" });
    const runId = await approvedRun(t, 9);
    const usdGl = await glAccount(t, "1025", "USD Current Account");
    await linkBank(t, usdGl, "USD");

    const bad = await t.as.post(`/api/payroll-runs/${runId}/pay`, {
      paymentAccountId: usdGl,
      paymentDate: "2026-09-30",
    });
    expect(bad.status, bad.text).toBe(422);
    expect(bad.body.code).toBe("PAYMENT_ACCOUNT_CURRENCY_MISMATCH");
    expect(await paymentEntries(t)).toBe(0);
    const st = await h.sql<{ status: string }>(`SELECT status FROM payroll_runs WHERE id = $1`, [
      runId,
    ]);
    expect(st[0].status).toBe("approved");

    // A cash account with no bank_accounts row passes the currency check.
    const cash = await accountByCode(t, "1020");
    const ok = await t.as.post(`/api/payroll-runs/${runId}/pay`, {
      paymentAccountId: cash.id,
      paymentDate: "2026-09-30",
    });
    expect(ok.status, ok.text).toBe(200);
  });

  it("run payment: an AED bank account succeeds", async () => {
    const t = await h.createTenant({ name: "T345Aed" });
    const runId = await approvedRun(t, 9);
    const aedGl = await glAccount(t, "1026", "AED Current Account");
    await linkBank(t, aedGl, "AED");
    const ok = await t.as.post(`/api/payroll-runs/${runId}/pay`, {
      paymentAccountId: aedGl,
      paymentDate: "2026-09-30",
    });
    expect(ok.status, ok.text).toBe(200);
  });

  it("settlement payment and pension payment refuse a USD bank", async () => {
    const t = await h.createTenant({ name: "T345Other" });
    const base = `/api/companies/${t.company.id}`;
    const emp = await t.as.post(`${base}/employees`, {
      fullName: "Leaving Soon",
      nationality: "IN",
      joinDate: "2018-01-01",
      basicSalary: "10000.00",
      housingAllowance: "3000.00",
    });
    expect(emp.status, emp.text).toBe(201);
    const settlement = await t.as.post(`${base}/payroll/settlements`, {
      employeeId: emp.body.id,
      terminationDate: "2026-10-15",
      reason: "Resignation",
      noticeDaysInLieu: 0,
      leaveEncashmentDays: 0,
    });
    expect(settlement.status, settlement.text).toBe(201);
    const usdGl = await glAccount(t, "1025", "USD Current Account");
    await linkBank(t, usdGl, "USD");

    const sBad = await t.as.post(`${base}/payroll/settlements/${settlement.body.id}/pay`, {
      paymentAccountId: usdGl,
      paymentDate: "2026-10-20",
    });
    expect(sBad.status, sBad.text).toBe(422);
    expect(sBad.body.code).toBe("PAYMENT_ACCOUNT_CURRENCY_MISMATCH");

    const pBad = await t.as.post(`${base}/payroll/pension-payments`, {
      fund: "gpssa",
      amount: "100.00",
      paymentDate: "2026-10-20",
      paymentAccountId: usdGl,
    });
    expect(pBad.status, pBad.text).toBe(422);
    expect(pBad.body.code).toBe("PAYMENT_ACCOUNT_CURRENCY_MISMATCH");

    const bank = await accountByCode(t, "1020");
    const sOk = await t.as.post(`${base}/payroll/settlements/${settlement.body.id}/pay`, {
      paymentAccountId: bank.id,
      paymentDate: "2026-10-20",
    });
    expect(sOk.status, sOk.text).toBe(200);
  });
});
