/**
 * T-120: auto-reconcile must not load every posted journal line into Node. The candidate pool is
 * bounded in SQL to unmatched, live entries on the statement line's bank GL account whose net
 * equals a statement amount; the proposed matches are unchanged.
 */
import { describe, expect, it, vi } from "vitest";
import { accountByCode, postJournalEntry, useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function bankAccount(t: Tenant, nameEn: string) {
  const r = await t.as.post(`${base(t)}/bank-accounts`, {
    nameEn,
    bankName: "Emirates NBD",
    currency: "AED",
  });
  expect(r.status, r.text).toBe(201);
  return r.body as { id: string; glAccountId: string; glAccount: { code: string } };
}

async function importCsv(t: Tenant, bankAccountId: string, rows: string[]) {
  const r = await t.as.post(`${base(t)}/bank-statements/import`, {
    bankAccountId,
    csvContent: ["Date,Description,Debit,Credit", ...rows].join("\n"),
    acknowledgeAmbiguity: true,
  });
  expect(r.status, r.text).toBe(201);
}

describe("T-120 auto-reconcile candidate pool", () => {
  it("bounds the journal pool in SQL and keeps the proposed matches", async () => {
    const t = await h.createTenant({ name: "Pool" });
    const main = await bankAccount(t, "Main current");
    const other = await bankAccount(t, "Other current");
    const [expense] = await h.sql<{ code: string }>(
      `SELECT code FROM accounts WHERE company_id = $1 AND type = 'expense' ORDER BY code LIMIT 1`,
      [t.company.id]
    );
    const offset = expense.code;
    const put = (bank: { glAccount: { code: string } }, date: string, amt: number, desc: string) =>
      postJournalEntry(t, {
        date,
        description: desc,
        lines: [
          { code: bank.glAccount.code, debit: amt },
          { code: offset, credit: amt },
        ],
      });

    // Wanted: unmatched receipts on the main bank GL at the statement amounts (one far in the
    // past: the matcher scores on amount, so an old exact-amount entry is still a candidate).
    const e500 = await put(main, "2026-10-05", 500, "Customer receipt 500");
    const e777 = await put(main, "2026-01-02", 777, "Old receipt 777");
    // Already matched (active allocation) must be excluded.
    const eMatched = await put(main, "2026-10-05", 900, "Matched receipt 900");
    // Noise: other amounts on the main bank, same amounts on another bank's GL.
    for (let i = 0; i < 25; i++) await put(main, "2026-09-01", 10 + i, `Noise ${i}`);
    for (let i = 0; i < 10; i++) await put(other, "2026-10-05", 500, `Other bank ${i}`);
    await put(other, "2026-10-05", 777, "Other bank 777");

    await importCsv(t, main.id, [
      "2026-10-06,CUSTOMER RECEIPT,,500.00",
      "2026-10-07,OLD RECEIPT,,777.00",
      "2026-10-08,MATCHED RECEIPT,,900.00",
    ]);
    const txns = await h.sql<{ id: string }>(
      `SELECT id FROM bank_transactions WHERE company_id = $1 AND description = 'MATCHED RECEIPT'`,
      [t.company.id]
    );
    await h.sql(
      `INSERT INTO bank_transaction_matches
         (company_id, bank_transaction_id, match_group_id, target_type, journal_entry_id, status)
       VALUES ($1, $2, gen_random_uuid(), 'journal', $3, 'active')`,
      [t.company.id, txns[0].id, eMatched.id]
    );

    const { storage } = await import("../../server/storage");
    const mainGl = (await accountByCode(t, main.glAccount.code)).id;

    // The pool: only the two unmatched entries on the right account at the statement amounts.
    const pool = await storage.getBankCashCandidateEntries(
      t.company.id,
      [mainGl],
      [50000, 77700, 90000]
    );
    expect(pool.map((r) => r.entryId).sort()).toEqual([e500.id, e777.id].sort());
    expect(pool.every((r) => r.accountId === mainGl)).toBe(true);
    expect(pool.find((r) => r.entryId === e500.id)?.netFils).toBe(50000);
    expect(await storage.getBankCashCandidateEntries(t.company.id, [], [50000])).toEqual([]);
    // Tenancy: another company's id gets nothing.
    const t2 = await h.createTenant({ name: "Pool 2" });
    expect(await storage.getBankCashCandidateEntries(t2.company.id, [mainGl], [50000])).toEqual([]);

    // The service never loads the whole ledger.
    const loadAll = vi.spyOn(storage as any, "getPostedJournalEntriesWithLines");
    const { autoReconcileTransactions } =
      await import("../../server/services/auto-reconcile.service");
    const result = await autoReconcileTransactions(t.company.id);
    expect(loadAll).not.toHaveBeenCalled();
    loadAll.mockRestore();

    const byDesc = new Map(result.matches.map((m) => [m.bankDescription, m]));
    expect(byDesc.get("CUSTOMER RECEIPT")).toMatchObject({
      matchedType: "journal_entry",
      matchedId: e500.id,
    });
    expect(byDesc.get("OLD RECEIPT")).toMatchObject({
      matchedType: "journal_entry",
      matchedId: e777.id,
    });
    // The already-matched entry is not offered again.
    expect(result.matches.some((m) => m.matchedId === eMatched.id)).toBe(false);
    expect(result.matches).toHaveLength(2);
  });
});
