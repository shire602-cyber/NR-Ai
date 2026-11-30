process.env.DB_POOL_MAX = "1";

/**
 * T-079: deleting a bank-linked pending AI journal draft releases the bank match.
 *
 * DELETE /api/journal/:id on a draft that backs a pending bank_transaction_matches row used to
 * null the FK and leave the match pending, so applyMatch answered 409 MATCH_PENDING_REVIEW until
 * someone unmatched the line on Banking. The route now releases the match through the bank seam
 * (unmatchTransaction), which deletes the draft in the same ledger transaction.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function setup(name: string) {
  const t = await h.createTenant({ name });
  const acct = await t.as.post(`${base(t)}/bank-accounts`, {
    nameEn: "Main current",
    bankName: "Emirates NBD",
    currency: "AED",
  });
  expect(acct.status, acct.text).toBe(201);
  const imp = await t.as.post(`${base(t)}/bank-statements/import`, {
    bankAccountId: acct.body.id,
    csvContent: ["Date,Description,Debit,Credit", "2026-10-05,OFFICE RENT,7000.00,"].join("\n"),
    acknowledgeAmbiguity: true,
  });
  expect(imp.status, imp.text).toBe(201);
  const [line] = await h.sql<{ id: string }>(
    `SELECT id FROM bank_transactions WHERE company_id = $1 AND bank_statement_account_id = $2`,
    [t.company.id, acct.body.id]
  );
  const expense = await accountByCode(t, "5000");
  await h.sql(
    `INSERT INTO ai_gl_queue (company_id, bank_transaction_id, description, amount, transaction_date,
                              suggested_account_id, suggested_category, ai_confidence, ai_reason, status)
     VALUES ($1, $2, 'OFFICE RENT', 7000, '2026-10-05', $3, 'expense', 0.95, 'rule match', 'pending_review')`,
    [t.company.id, line.id, expense.id]
  );
  const { autoPostHighConfidence } = await import("../../server/services/autonomous-gl.service");
  const auto = await autoPostHighConfidence(t.company.id);
  expect(auto.errors).toEqual([]);
  expect(auto.posted).toBe(1);
  const [match] = await h.sql<{ id: string; status: string; journal_entry_id: string }>(
    `SELECT id, status, journal_entry_id FROM bank_transaction_matches WHERE bank_transaction_id = $1`,
    [line.id]
  );
  expect(match.status).toBe("pending");
  return {
    t,
    txnId: line.id,
    expenseId: expense.id,
    draftId: match.journal_entry_id,
    matchId: match.id,
  };
}

describe("T-079 deleting a bank-linked pending draft", () => {
  it("releases the pending match so the bank line can be matched again", async () => {
    const { t, txnId, expenseId, draftId, matchId } = await setup("T079Delete");

    // Pre-condition: while the draft is pending, a manual match is refused.
    const blocked = await t.as.post(`${base(t)}/bank-statements/${txnId}/create-entry`, {
      accountId: expenseId,
    });
    expect(blocked.status, blocked.text).toBe(409);

    // The journal delete route enforces the 5-year retention window (retention_expires_at is
    // generated from created_at), so age the draft the way wp6-ledger-delete-seams does.
    await h.sql(
      `UPDATE journal_entries SET created_at = now() - interval '6 years' WHERE id = $1`,
      [draftId]
    );
    const del = await t.as.delete(`/api/journal/${draftId}`);
    expect(del.status, del.text).toBe(200);

    expect(await h.sql(`SELECT id FROM journal_entries WHERE id = $1`, [draftId])).toHaveLength(0);
    const [match] = await h.sql<{ status: string }>(
      `SELECT status FROM bank_transaction_matches WHERE id = $1`,
      [matchId]
    );
    expect(match.status).not.toBe("pending");
    expect(match.status).toBe("reversed");
    const [line] = await h.sql<{ is_reconciled: boolean; match_status: string }>(
      `SELECT is_reconciled, match_status FROM bank_transactions WHERE id = $1`,
      [txnId]
    );
    expect(line).toEqual({ is_reconciled: false, match_status: "unmatched" });

    const again = await t.as.post(`${base(t)}/bank-statements/${txnId}/create-entry`, {
      accountId: expenseId,
    });
    expect(again.status, again.text).toBe(201);
  });

  it("another tenant's delete is a 404 and leaves the match pending", async () => {
    const { draftId, matchId } = await setup("T079Owner");
    const other = await h.createTenant({ name: "T079Other" });

    const del = await other.as.delete(`/api/journal/${draftId}`);
    expect(del.status, del.text).toBe(404);

    expect(await h.sql(`SELECT id FROM journal_entries WHERE id = $1`, [draftId])).toHaveLength(1);
    const [match] = await h.sql<{ status: string }>(
      `SELECT status FROM bank_transaction_matches WHERE id = $1`,
      [matchId]
    );
    expect(match.status).toBe("pending");
  });
});
