/**
 * T-487: reject an approved, unpaid expense claim. Reverses the approval accrual journal (dated
 * by the kernel), refuses paid / payroll-paid / bank-matched claims and is safe to replay.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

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

async function approvedClaim(t: Tenant): Promise<{ id: string; entryId: string }> {
  const c = await t.as.post(claimsUrl(t), { title: "January travel", items: [item] });
  expect(c.status, c.text).toBe(200);
  expect((await t.as.post(`/api/expense-claims/${c.body.id}/submit`, {})).status).toBe(200);
  const a = await t.as.post(`/api/expense-claims/${c.body.id}/approve`, {});
  expect(a.status, a.text).toBe(200);
  return { id: c.body.id as string, entryId: a.body.journal_entry_id as string };
}

/** Account codes the approval entry expensed (debit 100.00) and claimed input VAT on (debit 5.00). */
async function approvalDebitCodes(entryId: string): Promise<{ expense: string; vat: string }> {
  const rows = await h.sql<{ code: string; debit: string }>(
    `SELECT a.code, jl.debit::text AS debit FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
      WHERE jl.entry_id = $1 AND jl.debit > 0`,
    [entryId]
  );
  const by = (d: number) => rows.find((r) => Number(r.debit) === d)!.code;
  return { expense: by(100), vat: by(5) };
}

/** Net credit balance (credit - debit) in fils of one account code, posted entries only. */
async function accountFils(t: Tenant, code: string): Promise<number> {
  const rows = await h.sql<{ n: string }>(
    `SELECT COALESCE(SUM(ROUND(jl.credit*100) - ROUND(jl.debit*100)),0)::bigint AS n
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND a.code = $2`,
    [t.company.id, code]
  );
  return Number(rows[0].n);
}

const status = async (id: string) =>
  (await h.sql<{ status: string }>(`SELECT status FROM expense_claims WHERE id = $1`, [id]))[0]
    .status;

describe("T-487 reject an approved expense claim", () => {
  it("reverses the approval entry, rejects the claim, and a replay is idempotent", async () => {
    const t = await h.createTenant();
    const { id, entryId } = await approvedClaim(t);
    expect(await accountFils(t, "2045")).toBe(10_500);

    const r = await t.as.post(`/api/expense-claims/${id}/reject-approved`, { reason: "Duplicate" });
    expect(r.status, r.text).toBe(200);
    expect(r.body.status).toBe("rejected");
    expect(r.body.review_notes).toBe("Duplicate");
    expect(r.body.replay).toBe(false);
    expect(await accountFils(t, "2045")).toBe(0);
    const codes = await approvalDebitCodes(entryId);
    expect(await accountFils(t, codes.expense)).toBe(0);
    expect(await accountFils(t, codes.vat)).toBe(0);
    const orig = await h.sql<{ reversed_by_entry_id: string | null }>(
      `SELECT reversed_by_entry_id FROM journal_entries WHERE id = $1`,
      [entryId]
    );
    expect(orig[0].reversed_by_entry_id).toBe(r.body.reversal_entry_id);

    const again = await t.as.post(`/api/expense-claims/${id}/reject-approved`, { reason: "Dup" });
    expect(again.status, again.text).toBe(200);
    expect(again.body.replay).toBe(true);
    expect(again.body.reversal_entry_id).toBe(r.body.reversal_entry_id);
    const reversals = await h.sql<{ n: string }>(
      `SELECT COUNT(*)::int AS n FROM journal_entries
        WHERE company_id = $1 AND entry_kind = 'reversal'`,
      [t.company.id]
    );
    expect(Number(reversals[0].n)).toBe(1);
    const audit = await h.sql<{ n: string }>(
      `SELECT COUNT(*)::int AS n FROM audit_logs WHERE resource_id = $1 AND action = 'expense_claim.reject_approved'`,
      [id]
    );
    expect(Number(audit[0].n)).toBe(1);
    // The claim cannot be approved or paid again.
    expect((await t.as.post(`/api/expense-claims/${id}/approve`, {})).status).toBe(409);
    expect((await t.as.post(`/api/expense-claims/${id}/mark-paid`, {})).status).toBe(409);
  });

  it("409 CLAIM_PAID for a paid claim; unpay first, then it works", async () => {
    const t = await h.createTenant();
    const { id } = await approvedClaim(t);
    expect((await t.as.post(`/api/expense-claims/${id}/mark-paid`, {})).status).toBe(200);
    const r = await t.as.post(`/api/expense-claims/${id}/reject-approved`, { reason: "x" });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("CLAIM_PAID");
    expect((await t.as.post(`/api/expense-claims/${id}/unpay`, { reason: "u" })).status).toBe(200);
    const ok = await t.as.post(`/api/expense-claims/${id}/reject-approved`, { reason: "x" });
    expect(ok.status, ok.text).toBe(200);
    expect(await accountFils(t, "2045")).toBe(0);
  });

  it("409 when the claim was paid through payroll (live payroll payment entry)", async () => {
    const t = await h.createTenant();
    const { id } = await approvedClaim(t);
    const run = await t.as.post(`/api/companies/${t.company.id}/payroll-runs`, {
      periodMonth: 1,
      periodYear: 2026,
    });
    expect(run.status, run.text).toBe(201);
    await h.sql(`UPDATE payroll_runs SET status = 'paid' WHERE id = $1`, [run.body.id]);
    // The state before the claim row catches up: still approved, run linked.
    await h.sql(`UPDATE expense_claims SET payroll_run_id = $2 WHERE id = $1`, [id, run.body.id]);
    await h.sql(
      `INSERT INTO journal_entries (company_id, entry_number, date, status, source, source_id, created_by)
       VALUES ($1, 'PAYROLL-T487', now(), 'posted', 'payroll_payment', $2, $3)`,
      [t.company.id, run.body.id, t.user.id]
    );
    const before = await accountFils(t, "2045");
    const r = await t.as.post(`/api/expense-claims/${id}/reject-approved`, { reason: "x" });
    expect(r.status, r.text).toBe(409);
    expect(r.body.code).toBe("CLAIM_PAID_VIA_PAYROLL");
    expect(await accountFils(t, "2045")).toBe(before);
    expect(await status(id)).toBe("approved");
  });

  it("a stale payroll_run_id on a reversed run does not block the rejection", async () => {
    const t = await h.createTenant();
    const { id, entryId } = await approvedClaim(t);
    const run = await t.as.post(`/api/companies/${t.company.id}/payroll-runs`, {
      periodMonth: 1,
      periodYear: 2026,
    });
    await h.sql(`UPDATE payroll_runs SET status = 'reversed' WHERE id = $1`, [run.body.id]);
    await h.sql(`UPDATE expense_claims SET payroll_run_id = $2 WHERE id = $1`, [id, run.body.id]);
    const r = await t.as.post(`/api/expense-claims/${id}/reject-approved`, { reason: "x" });
    expect(r.status, r.text).toBe(200);
    expect(await accountFils(t, "2045")).toBe(0);
    expect(await accountFils(t, (await approvalDebitCodes(entryId)).expense)).toBe(0);
    // T-499: the rejected claim is off the payroll queue.
    const q = await h.sql<{ p: string | null; v: boolean }>(
      `SELECT payroll_run_id AS p, reimburse_via_payroll AS v FROM expense_claims WHERE id = $1`,
      [id]
    );
    expect(q[0]).toEqual({ p: null, v: false });
  });

  it("T-499 409 CLAIM_IN_PAYROLL while the claim is on a calculated payroll run", async () => {
    const t = await h.createTenant();
    const { id } = await approvedClaim(t);
    const run = await t.as.post(`/api/companies/${t.company.id}/payroll-runs`, {
      periodMonth: 1,
      periodYear: 2026,
    });
    await h.sql(`UPDATE payroll_runs SET status = 'calculated' WHERE id = $1`, [run.body.id]);
    await h.sql(
      `UPDATE expense_claims SET payroll_run_id = $2, reimburse_via_payroll = true WHERE id = $1`,
      [id, run.body.id]
    );
    const r = await t.as.post(`/api/expense-claims/${id}/reject-approved`, { reason: "x" });
    expect(r.status, r.text).toBe(409);
    expect(r.body.code).toBe("CLAIM_IN_PAYROLL");
    expect(await status(id)).toBe("approved");
    expect(await accountFils(t, "2045")).toBe(10_500);
    const q = await h.sql<{ p: string | null }>(
      `SELECT payroll_run_id AS p FROM expense_claims WHERE id = $1`,
      [id]
    );
    expect(q[0].p).toBe(run.body.id);
  });

  it("T-499 409 CLAIM_PAYMENT_EXISTS for an approved claim with a live payment entry", async () => {
    const t = await h.createTenant();
    const { id } = await approvedClaim(t);
    await h.sql(
      `INSERT INTO journal_entries (company_id, entry_number, date, status, source, source_id, created_by)
       VALUES ($1, 'CLAIMPAY-T499', now(), 'posted', 'expense_claim_payment', $2, $3)`,
      [t.company.id, id, t.user.id]
    );
    const r = await t.as.post(`/api/expense-claims/${id}/reject-approved`, { reason: "x" });
    expect(r.status, r.text).toBe(409);
    expect(r.body.code).toBe("CLAIM_PAYMENT_EXISTS");
    expect(await status(id)).toBe("approved");
    expect(await accountFils(t, "2045")).toBe(10_500);
  });

  it("T-499 two concurrent duplicate requests reverse once", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const t = await h.createTenant();
    const { id } = await approvedClaim(t);
    const url = `/api/expense-claims/${id}/reject-approved`;
    const [a, b] = await Promise.all([
      t.as.post(url, { reason: "dup" }),
      t.as.post(url, { reason: "dup" }),
    ]);
    expect([a.status, b.status], `${a.text} ${b.text}`).toEqual([200, 200]);
    expect([a.body.replay, b.body.replay].sort()).toEqual([false, true]);
    expect(a.body.reversal_entry_id).toBe(b.body.reversal_entry_id);
    const n = await h.sql<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM journal_entries WHERE company_id = $1 AND entry_kind = 'reversal'`,
      [t.company.id]
    );
    expect(Number(n[0].n)).toBe(1);
    expect(await accountFils(t, "2045")).toBe(0);
  });

  it("409 PAYMENT_BANK_MATCHED while the approval entry is matched to a bank line", async () => {
    const t = await h.createTenant();
    const base = `/api/companies/${t.company.id}`;
    const bank = await t.as.post(`${base}/bank-accounts`, {
      nameEn: "Main current",
      bankName: "Emirates NBD",
      currency: "AED",
    });
    expect(bank.status, bank.text).toBe(201);
    const { id, entryId } = await approvedClaim(t);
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
      [t.company.id, list.body[0].id, entryId]
    );
    const r = await t.as.post(`/api/expense-claims/${id}/reject-approved`, { reason: "x" });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("PAYMENT_BANK_MATCHED");
    expect(await status(id)).toBe("approved");
    expect(await accountFils(t, "2045")).toBe(10_500);
  });

  it("requires a reason, 404 for another tenant, 403 for employee and viewer roles", async () => {
    const owner = await h.createTenant();
    const other = await h.createSecondTenant();
    const member = await h.createTenant({ name: "TenantC" });
    const { id } = await approvedClaim(owner);
    expect((await owner.as.post(`/api/expense-claims/${id}/reject-approved`, {})).status).toBe(400);
    expect(
      (await other.as.post(`/api/expense-claims/${id}/reject-approved`, { reason: "x" })).status
    ).toBe(404);
    await h.sql(
      `INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'employee')`,
      [owner.company.id, member.user.id]
    );
    const r = await member.as.post(`/api/expense-claims/${id}/reject-approved`, { reason: "x" });
    expect(r.status).toBe(403);
    expect(await status(id)).toBe("approved");
    await h.sql(`UPDATE company_users SET role = 'viewer' WHERE company_id = $1 AND user_id = $2`, [
      owner.company.id,
      member.user.id,
    ]);
    expect(
      (await member.as.post(`/api/expense-claims/${id}/reject-approved`, { reason: "x" })).status
    ).toBe(403);
  });

  it("409 CLAIM_NOT_APPROVED for a submitted claim", async () => {
    const t = await h.createTenant();
    const c = await t.as.post(claimsUrl(t), { title: "T", items: [item] });
    await t.as.post(`/api/expense-claims/${c.body.id}/submit`, {});
    const r = await t.as.post(`/api/expense-claims/${c.body.id}/reject-approved`, { reason: "x" });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("CLAIM_NOT_APPROVED");
  });
});
