/**
 * T-626: unapproving a payroll run reverses its accrual (Cr 2032 Pension payable). When pension
 * payments to a fund were already posted, that would leave the pension liability negative, so the
 * unapprove is refused with 409 PENSION_PAYMENT_EXISTS and nothing is reversed.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();

async function approvedRun(t: Tenant) {
  const c = `/api/companies/${t.company.id}`;
  const emp = await t.as.post(`${c}/employees`, {
    fullName: "Dubai National",
    nationality: "AE",
    joinDate: "2022-01-01",
    basicSalary: "20000.00",
    housingAllowance: "5000.00",
  });
  expect(emp.status, emp.text).toBe(201);
  const run = await t.as.post(`${c}/payroll-runs`, { periodMonth: 9, periodYear: 2026 });
  expect(run.status, run.text).toBe(201);
  const runId = run.body.id as string;
  expect((await t.as.post(`/api/payroll-runs/${runId}/calculate`, {})).status).toBe(200);
  const approved = await t.as.post(`/api/payroll-runs/${runId}/approve`, {});
  expect(approved.status, approved.text).toBe(200);
  return { c, runId };
}

async function pension2032(t: Tenant): Promise<number> {
  const rows = await h.sql<{ n: string }>(
    `SELECT COALESCE(SUM(ROUND(jl.debit*100) - ROUND(jl.credit*100)), 0)::bigint AS n
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND a.code = '2032'`,
    [t.company.id]
  );
  return Number(rows[0].n);
}

describe("[T-626] unapproveRun and pension payments", () => {
  it("refuses with 409 when pension was paid, reverses nothing, and works after the payment is reversed", async () => {
    const t = await h.createTenant({ name: "T626Paid" });
    const { c, runId } = await approvedRun(t);
    const accrued = await pension2032(t);
    expect(accrued).toBeLessThan(0);
    const bank = await accountByCode(t, "1020");
    const paid = await t.as.post(`${c}/payroll/pension-payments`, {
      fund: "gpssa",
      amount: "100.00",
      paymentDate: "2026-10-10",
      paymentAccountId: bank.id,
    });
    expect(paid.status, paid.text).toBe(201);
    const before = await pension2032(t);

    const refused = await t.as.post(`/api/payroll-runs/${runId}/unapprove`, { reason: "Redo" });
    expect(refused.status, refused.text).toBe(409);
    expect(refused.body.code).toBe("PENSION_PAYMENT_EXISTS");
    const [run] = await h.sql<{ status: string; journal_entry_id: string | null }>(
      `SELECT status, journal_entry_id FROM payroll_runs WHERE id = $1`,
      [runId]
    );
    expect(run.status).toBe("approved");
    expect(run.journal_entry_id).toBeTruthy();
    const reversals = await h.sql<{ n: string }>(
      `SELECT count(*)::text AS n FROM journal_entries
        WHERE company_id = $1 AND source = 'payroll' AND entry_kind = 'reversal'`,
      [t.company.id]
    );
    expect(reversals[0].n).toBe("0");
    expect(await pension2032(t)).toBe(before);

    const rev = await t.as.post(`${c}/payroll/pension-payments/${paid.body.id}/reverse`, {
      reason: "Wrong fund",
    });
    expect(rev.status, rev.text).toBe(200);
    const ok = await t.as.post(`/api/payroll-runs/${runId}/unapprove`, { reason: "Redo" });
    expect(ok.status, ok.text).toBe(200);
    expect(ok.body.status).toBe("reversed");
    expect(await pension2032(t)).toBe(0);
  });

  it("unapproving a run with no pension payments still works", async () => {
    const t = await h.createTenant({ name: "T626Unpaid" });
    const { runId } = await approvedRun(t);
    const ok = await t.as.post(`/api/payroll-runs/${runId}/unapprove`, { reason: "Redo" });
    expect(ok.status, ok.text).toBe(200);
    expect(ok.body.status).toBe("reversed");
    expect(await pension2032(t)).toBe(0);
  });
});
