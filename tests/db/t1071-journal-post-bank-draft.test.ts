process.env.DB_POOL_MAX = "1";

/**
 * T-1071: posting a bank-linked pending draft from /journal confirms the bank line too (through
 * confirmPendingEntry), instead of posting the entry and leaving the match pending and the line
 * unreconciled. Another tenant still gets a 404 and nothing changes.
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

describe("T-1071 posting a bank-linked draft from /journal", () => {
  for (const action of ["post"] as const) {
    it(`${action} confirms the pending match and reconciles the bank line`, async () => {
      const { t, txnId, draftId, matchId } = await setup(`T1071${action}`);
      const r = await t.as.post(`/api/journal/${draftId}/${action}`, {});
      expect(r.status, r.text).toBe(200);
      const [entry] = await h.sql<{ status: string }>(
        `SELECT status FROM journal_entries WHERE id = $1`,
        [draftId]
      );
      expect(entry.status).toBe("posted");
      const [match] = await h.sql<{ status: string }>(
        `SELECT status FROM bank_transaction_matches WHERE id = $1`,
        [matchId]
      );
      expect(match.status).toBe("active");
      const [line] = await h.sql<{ is_reconciled: boolean; match_status: string }>(
        `SELECT is_reconciled, match_status FROM bank_transactions WHERE id = $1`,
        [txnId]
      );
      expect(line).toEqual({ is_reconciled: true, match_status: "matched" });
    });
  }

  it("approve (a second approver) confirms the pending match and reconciles the bank line", async () => {
    const { t, txnId, draftId, matchId } = await setup("T1071approve");
    const checker = await h.createSecondTenant();
    await h.sql("INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'owner')", [
      t.company.id,
      checker.user.id,
    ]);
    const r = await checker.as.post(`/api/journal/${draftId}/approve`, {});
    expect(r.status, r.text).toBe(200);
    const [entry] = await h.sql<{ status: string }>(
      `SELECT status FROM journal_entries WHERE id = $1`,
      [draftId]
    );
    expect(entry.status).toBe("posted");
    const [match] = await h.sql<{ status: string }>(
      `SELECT status FROM bank_transaction_matches WHERE id = $1`,
      [matchId]
    );
    expect(match.status).toBe("active");
    const [line] = await h.sql<{ is_reconciled: boolean }>(
      `SELECT is_reconciled FROM bank_transactions WHERE id = $1`,
      [txnId]
    );
    expect(line.is_reconciled).toBe(true);
  });

  it("another tenant gets a 404 and the draft stays pending", async () => {
    const { draftId, matchId } = await setup("T1071owner");
    const other = await h.createTenant({ name: "T1071other" });
    const r = await other.as.post(`/api/journal/${draftId}/post`, {});
    expect(r.status, r.text).toBe(404);
    const [match] = await h.sql<{ status: string }>(
      `SELECT status FROM bank_transaction_matches WHERE id = $1`,
      [matchId]
    );
    expect(match.status).toBe("pending");
  });
});
