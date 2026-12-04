/**
 * T-486: unpay a paid expense claim. Reverses the expense_claim_payment journal, re-opens the
 * claim (approved, payment fields cleared) and lets it be paid again from another account.
 */
import { describe, expect, it } from "vitest";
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
});
