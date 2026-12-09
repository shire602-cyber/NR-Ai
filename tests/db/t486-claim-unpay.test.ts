/**
 * T-486: unpay a paid expense claim. Reverses the expense_claim_payment journal, re-opens the
 * claim (approved, payment fields cleared) and lets it be paid again from another account.
 */
import { describe, expect, it } from "vitest";
import { todayDubai } from "@shared/accounting-date";
import { uaeToday } from "@shared/uae-date";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();

const claimsUrl = (t: Tenant) => `/api/companies/${t.company.id}/expense-claims`;
const item = {
  expense_date: "2026-01-10",
  category: "Travel",
  description: "Taxi to client",
  amount: 100,
  vat_amount: 5,
  has_tax_invoice: true,
};

/** Net credit balance (credit - debit) in fils of one account code, posted entries only. */
async function creditFils(t: Tenant, code: string): Promise<number> {
  const rows = await h.sql<{ n: string }>(
    `SELECT COALESCE(SUM(ROUND(jl.credit*100) - ROUND(jl.debit*100)),0)::bigint AS n
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND a.code = $2`,
    [t.company.id, code]
  );
  return Number(rows[0].n);
}

async function approvedClaim(t: Tenant): Promise<string> {
  const c = await t.as.post(claimsUrl(t), { title: "January travel", items: [item] });
  expect(c.status, c.text).toBe(200);
  expect((await t.as.post(`/api/expense-claims/${c.body.id}/submit`, {})).status).toBe(200);
  const a = await t.as.post(`/api/expense-claims/${c.body.id}/approve`, {});
  expect(a.status, a.text).toBe(200);
  return c.body.id as string;
}

describe("T-486 expense claim unpay", () => {
  it("reverses the payment, re-opens the claim and allows a re-pay from another bank", async () => {
    const t = await h.createTenant();
    const claimId = await approvedClaim(t);
    const bankA = await accountByCode(t, "1020");
    const bankB = await accountByCode(t, "1030");
    const bankABefore = await creditFils(t, "1020");
    expect(await creditFils(t, "2045")).toBe(10_500);

    const paid = await t.as.post(`/api/expense-claims/${claimId}/mark-paid`, {
      payment_reference: "TRX-1",
      payment_account_id: bankA.id,
    });
    expect(paid.status, paid.text).toBe(200);
    expect(await creditFils(t, "2045")).toBe(0);
    expect(await creditFils(t, "1020")).toBe(bankABefore + 10_500);
    const firstEntry = paid.body.journal_entry_id as string;

    const un = await t.as.post(`/api/expense-claims/${claimId}/unpay`, { reason: "Wrong bank" });
    expect(un.status, un.text).toBe(200);
    expect(un.body.status).toBe("approved");
    expect(un.body.paid_at).toBeNull();
    expect(un.body.paid_by).toBeNull();
    expect(un.body.payment_reference).toBeNull();
    expect(un.body.payment_account_id).toBeNull();
    expect(await creditFils(t, "1020")).toBe(bankABefore);
    expect(await creditFils(t, "2045")).toBe(10_500);
    const orig = await h.sql<{ reversed_by_entry_id: string | null }>(
      `SELECT reversed_by_entry_id FROM journal_entries WHERE id = $1`,
      [firstEntry]
    );
    expect(orig[0].reversed_by_entry_id).toBe(un.body.reversal_entry_id);
    const audit = await h.sql<{ n: string }>(
      `SELECT COUNT(*)::int AS n FROM audit_logs WHERE resource_id = $1 AND action = 'expense_claim.unpaid'`,
      [claimId]
    );
    expect(Number(audit[0].n)).toBe(1);

    // Unpaid twice is refused.
    const again = await t.as.post(`/api/expense-claims/${claimId}/unpay`, { reason: "again" });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe("CLAIM_NOT_PAID");

    // Re-pay posts a NEW entry (the old idempotency key must not replay the reversed one).
    const bankBBefore = await creditFils(t, "1030");
    const repaid = await t.as.post(`/api/expense-claims/${claimId}/mark-paid`, {
      payment_account_id: bankB.id,
    });
    expect(repaid.status, repaid.text).toBe(200);
    expect(repaid.body.status).toBe("paid");
    expect(repaid.body.journal_entry_id).not.toBe(firstEntry);
    expect(await creditFils(t, "1030")).toBe(bankBBefore + 10_500);
    expect(await creditFils(t, "1020")).toBe(bankABefore);
    expect(await creditFils(t, "2045")).toBe(0);
    const live = await h.sql<{ n: string }>(
      `SELECT COUNT(*)::int AS n FROM journal_entries
        WHERE company_id = $1 AND source = 'expense_claim_payment' AND source_id = $2
          AND reversed_by_entry_id IS NULL`,
      [t.company.id, claimId]
    );
    expect(Number(live[0].n)).toBe(1);

    // A second cycle also works (key carries the prior payment count).
    expect(
      (await t.as.post(`/api/expense-claims/${claimId}/unpay`, { reason: "second" })).status
    ).toBe(200);
    const third = await t.as.post(`/api/expense-claims/${claimId}/mark-paid`, {});
    expect(third.status, third.text).toBe(200);
    expect(await creditFils(t, "2045")).toBe(0);
  });

  it("409 when the claim is not paid", async () => {
    const t = await h.createTenant();
    const claimId = await approvedClaim(t);
    const r = await t.as.post(`/api/expense-claims/${claimId}/unpay`, { reason: "nope" });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("CLAIM_NOT_PAID");
  });

  it("requires a reason and hides another tenant's claim (404)", async () => {
    const t = await h.createTenant();
    const other = await h.createSecondTenant();
    const claimId = await approvedClaim(t);
    expect((await t.as.post(`/api/expense-claims/${claimId}/unpay`, {})).status).toBe(400);
    expect(
      (await other.as.post(`/api/expense-claims/${claimId}/unpay`, { reason: "x" })).status
    ).toBe(404);
  });

  it("409 when the claim was paid through payroll; it reverses through the payroll run", async () => {
    const t = await h.createTenant();
    const claimId = await approvedClaim(t);
    const run = await t.as.post(`/api/companies/${t.company.id}/payroll-runs`, {
      periodMonth: 1,
      periodYear: 2026,
    });
    expect(run.status, run.text).toBe(201);
    // Full payroll payment setup (employee, calculate, approve, pay) is covered by
    // s2-purchases-residuals; here the claim is put in the state that payment leaves it in.
    await h.sql(`UPDATE payroll_runs SET status = 'paid' WHERE id = $1`, [run.body.id]);
    await h.sql(
      `UPDATE expense_claims SET status = 'paid', payroll_run_id = $2, paid_at = now() WHERE id = $1`,
      [claimId, run.body.id]
    );
    const before = await creditFils(t, "2045");
    const r = await t.as.post(`/api/expense-claims/${claimId}/unpay`, { reason: "wrong" });
    expect(r.status, r.text).toBe(409);
    expect(r.body.code).toBe("CLAIM_PAID_VIA_PAYROLL");
    expect(await creditFils(t, "2045")).toBe(before);
    const st = await h.sql<{ status: string }>(`SELECT status FROM expense_claims WHERE id = $1`, [
      claimId,
    ]);
    expect(st[0].status).toBe("paid");
  });

  it("403 for the employee role", async () => {
    const owner = await h.createTenant();
    const member = await h.createSecondTenant();
    // Maker-checker applies once a company has several members, so join after approval.
    const claimId = await approvedClaim(owner);
    const paid = await owner.as.post(`/api/expense-claims/${claimId}/mark-paid`, {});
    expect(paid.status, paid.text).toBe(200);
    await h.sql(
      `INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'employee')`,
      [owner.company.id, member.user.id]
    );
    const r = await member.as.post(`/api/expense-claims/${claimId}/unpay`, { reason: "x" });
    expect(r.status).toBe(403);
    const st = await h.sql<{ status: string }>(`SELECT status FROM expense_claims WHERE id = $1`, [
      claimId,
    ]);
    expect(st[0].status).toBe("paid");
  });

  async function payrollRun(t: Tenant, status: string): Promise<string> {
    const run = await t.as.post(`/api/companies/${t.company.id}/payroll-runs`, {
      periodMonth: 1,
      periodYear: 2026,
    });
    expect(run.status, run.text).toBe(201);
    await h.sql(`UPDATE payroll_runs SET status = $2 WHERE id = $1`, [run.body.id, status]);
    return run.body.id as string;
  }

  it("a stale payroll_run_id on a reversed run does not block unpaying a manual payment", async () => {
    const t = await h.createTenant();
    const claimId = await approvedClaim(t);
    const paid = await t.as.post(`/api/expense-claims/${claimId}/mark-paid`, {});
    expect(paid.status, paid.text).toBe(200);
    const runId = await payrollRun(t, "reversed");
    await h.sql(`UPDATE expense_claims SET payroll_run_id = $2 WHERE id = $1`, [claimId, runId]);
    const un = await t.as.post(`/api/expense-claims/${claimId}/unpay`, { reason: "wrong bank" });
    expect(un.status, un.text).toBe(200);
    expect(un.body.status).toBe("approved");
    expect(await creditFils(t, "2045")).toBe(10_500);
  });

  it("a live payment entry blocks a second mark-paid; a manual pay drops a stale run link", async () => {
    const t = await h.createTenant();
    const claimId = await approvedClaim(t);
    const runId = await payrollRun(t, "reversed");
    await h.sql(`UPDATE expense_claims SET payroll_run_id = $2 WHERE id = $1`, [claimId, runId]);
    const paid = await t.as.post(`/api/expense-claims/${claimId}/mark-paid`, {});
    expect(paid.status, paid.text).toBe(200);
    const link = await h.sql<{ payroll_run_id: string | null }>(
      `SELECT payroll_run_id FROM expense_claims WHERE id = $1`,
      [claimId]
    );
    expect(link[0].payroll_run_id).toBeNull();
    // What reopenRunClaims does after a payroll unpay: status back to approved, entry still live.
    await h.sql(`UPDATE expense_claims SET status = 'approved' WHERE id = $1`, [claimId]);
    const again = await t.as.post(`/api/expense-claims/${claimId}/mark-paid`, {});
    expect(again.status).toBe(409);
    expect(again.body.code).toBe("CLAIM_PAYMENT_EXISTS");
    const live = await h.sql<{ n: string }>(
      `SELECT COUNT(*)::int AS n FROM journal_entries
        WHERE company_id = $1 AND source = 'expense_claim_payment' AND source_id = $2
          AND reversed_by_entry_id IS NULL`,
      [t.company.id, claimId]
    );
    expect(Number(live[0].n)).toBe(1);
  });

  it("409 PAYMENT_BANK_MATCHED while the payment is matched to a bank line", async () => {
    const t = await h.createTenant();
    const base = `/api/companies/${t.company.id}`;
    const bank = await t.as.post(`${base}/bank-accounts`, {
      nameEn: "Main current",
      bankName: "Emirates NBD",
      currency: "AED",
    });
    expect(bank.status, bank.text).toBe(201);
    const claimId = await approvedClaim(t);
    const paid = await t.as.post(`/api/expense-claims/${claimId}/mark-paid`, {
      payment_account_id: bank.body.glAccountId,
    });
    expect(paid.status, paid.text).toBe(200);
    const imp = await t.as.post(`${base}/bank-statements/import`, {
      bankAccountId: bank.body.id,
      csvContent: "Date,Description,Debit,Credit\n2026-10-18,CLAIM PAYOUT,105.00,",
      acknowledgeAmbiguity: true,
    });
    expect(imp.status, imp.text).toBe(201);
    const list = await t.as.get(
      `${base}/bank-statements/transactions?bankAccountId=${bank.body.id}`
    );
    await h.sql(
      `INSERT INTO bank_transaction_matches
         (company_id, bank_transaction_id, match_group_id, target_type, journal_entry_id, status)
       VALUES ($1, $2, gen_random_uuid(), 'journal_entry', $3, 'active')`,
      [t.company.id, list.body[0].id, paid.body.journal_entry_id]
    );
    const r = await t.as.post(`/api/expense-claims/${claimId}/unpay`, { reason: "wrong" });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("PAYMENT_BANK_MATCHED");
    const st = await h.sql<{ status: string }>(`SELECT status FROM expense_claims WHERE id = $1`, [
      claimId,
    ]);
    expect(st[0].status).toBe("paid");
    // Once the match is released the unpay goes through.
    await h.sql(`UPDATE bank_transaction_matches SET status = 'reversed' WHERE company_id = $1`, [
      t.company.id,
    ]);
    expect(
      (await t.as.post(`/api/expense-claims/${claimId}/unpay`, { reason: "wrong" })).status
    ).toBe(200);
  });

  async function entryDate(entryId: string): Promise<string> {
    const rows = await h.sql<{ d: string }>(
      `SELECT to_char(date, 'YYYY-MM-DD') AS d FROM journal_entries WHERE id = $1`,
      [entryId]
    );
    return rows[0].d;
  }

  it("dates the reversal on the original date in an open period, today when it is locked", async () => {
    const t = await h.createTenant();
    const claimId = await approvedClaim(t);
    const paid = await t.as.post(`/api/expense-claims/${claimId}/mark-paid`, {
      payment_date: "2026-01-20",
    });
    expect(paid.status, paid.text).toBe(200);
    const un = await t.as.post(`/api/expense-claims/${claimId}/unpay`, { reason: "open" });
    expect(un.status, un.text).toBe(200);
    expect(await entryDate(un.body.reversal_entry_id)).toBe("2026-01-20");

    const repaid = await t.as.post(`/api/expense-claims/${claimId}/mark-paid`, {
      payment_date: "2026-01-21",
    });
    expect(repaid.status, repaid.text).toBe(200);
    await h.sql(
      `INSERT INTO month_end_close (company_id, period_end, status, lock_type, lock_scope)
       VALUES ($1, '2026-01-31', 'locked', 'hard', 'through')`,
      [t.company.id]
    );
    const locked = await t.as.post(`/api/expense-claims/${claimId}/unpay`, { reason: "locked" });
    expect(locked.status, locked.text).toBe(200);
    expect(await entryDate(locked.body.reversal_entry_id)).toBe(todayDubai());
  });

  it("a future-dated payment can be unpaid", async () => {
    const t = await h.createTenant();
    const claimId = await approvedClaim(t);
    const tomorrow = new Date(Date.parse(`${uaeToday()}T00:00:00Z`) + 86_400_000)
      .toISOString()
      .slice(0, 10);
    const paid = await t.as.post(`/api/expense-claims/${claimId}/mark-paid`, {
      payment_date: tomorrow,
    });
    expect(paid.status, paid.text).toBe(200);
    const un = await t.as.post(`/api/expense-claims/${claimId}/unpay`, { reason: "future" });
    expect(un.status, un.text).toBe(200);
    expect(un.body.status).toBe("approved");
    expect(await creditFils(t, "2045")).toBe(10_500);
  });
});
