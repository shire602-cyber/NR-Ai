/**
 * SP-AI: getMerchantExpenseAccountUsage is one company-scoped SQL aggregate behind
 * POST /api/ai/smart-suggest. It must return what the old JS path returned: receipts matched
 * case-insensitively with a journal entry, expense lines counted once per distinct entry, top 3 by
 * count, and never another company's rows.
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";
import { dubaiIso } from "../helpers/dates";

const h = useHarness();

async function expenseAccount(companyId: string, code: string, name: string): Promise<string> {
  const rows = await h.sql(
    `INSERT INTO accounts (company_id, code, name_en, type, sub_type, is_system_account)
     VALUES ($1, $2, $3, 'expense', NULL, false) RETURNING id`,
    [companyId, code, name]
  );
  return rows[0].id as string;
}

async function entry(companyId: string, userId: string, number: string): Promise<string> {
  const rows = await h.sql(
    `INSERT INTO journal_entries (company_id, entry_number, date, status, source, created_by)
     VALUES ($1, $2, $3, 'posted', 'receipt', $4) RETURNING id`,
    [companyId, number, dubaiIso(new Date()), userId]
  );
  return rows[0].id as string;
}

async function line(entryId: string, accountId: string) {
  await h.sql(
    `INSERT INTO journal_lines (entry_id, account_id, debit, credit) VALUES ($1, $2, 1, 0)`,
    [entryId, accountId]
  );
}

async function receipt(
  companyId: string,
  userId: string,
  merchant: string | null,
  entryId: string | null
) {
  await h.sql(
    `INSERT INTO receipts (company_id, uploaded_by, merchant, amount, journal_entry_id) VALUES ($1, $2, $3, 100, $4)`,
    [companyId, userId, merchant, entryId]
  );
}

describe("SP-AI smart-suggest merchant usage aggregate", () => {
  it("matches the old JS counts, top-3 order and company scope", async () => {
    const { storage } = await import("../../server/storage");
    const a = await h.createTenant({ emailVerified: true });
    const b = await h.createSecondTenant({ emailVerified: true });
    const utilities = await expenseAccount(a.company.id, "9101", "Utilities");
    const travel = await expenseAccount(a.company.id, "9102", "Travel");
    const office = await expenseAccount(a.company.id, "9103", "Office");
    const marketing = await expenseAccount(a.company.id, "9104", "Marketing");
    const otherCompanyExpense = await expenseAccount(b.company.id, "9101", "Other utilities");

    // Shared entry: two receipts point at it, so its lines count once.
    const shared = await entry(a.company.id, a.user.id, "A-1");
    await line(shared, utilities);
    await line(shared, utilities);
    await line(shared, travel);
    await line(shared, travel);
    const second = await entry(a.company.id, a.user.id, "A-2");
    await line(second, utilities);
    await line(second, office);
    const unrelated = await entry(a.company.id, a.user.id, "A-3");
    for (let i = 0; i < 5; i++) await line(unrelated, marketing);

    await receipt(a.company.id, a.user.id, "DEWA", shared);
    await receipt(a.company.id, a.user.id, "Dewa", shared);
    await receipt(a.company.id, a.user.id, "dewa", second);
    await receipt(a.company.id, a.user.id, "DEWA", null); // no journal entry: not counted
    await receipt(a.company.id, a.user.id, "Careem", unrelated); // other merchant
    await receipt(a.company.id, a.user.id, null, unrelated); // null merchant never matches

    // Another company with the same merchant and an account of its own.
    const otherEntry = await entry(b.company.id, b.user.id, "B-1");
    for (let i = 0; i < 5; i++) await line(otherEntry, otherCompanyExpense);
    await receipt(b.company.id, b.user.id, "DEWA", otherEntry);

    const usageA = await storage.getMerchantExpenseAccountUsage(a.company.id, "dewa");
    expect(usageA.receiptCount).toBe(3);
    // Utilities: 2 lines on the shared entry + 1 on the second entry = 3.
    // Travel: 2 lines on the shared entry. Office: 1 line on the second entry.
    expect(usageA.accounts).toEqual([
      { accountId: utilities, count: 3 },
      { accountId: travel, count: 2 },
      { accountId: office, count: 1 },
    ]);
    expect(usageA.accounts.map((x) => x.accountId)).not.toContain(otherCompanyExpense);
    expect(usageA.accounts.map((x) => x.accountId)).not.toContain(marketing);

    const usageB = await storage.getMerchantExpenseAccountUsage(b.company.id, "DEWA");
    expect(usageB).toEqual({
      receiptCount: 1,
      accounts: [{ accountId: otherCompanyExpense, count: 5 }],
    });

    const none = await storage.getMerchantExpenseAccountUsage(a.company.id, "Unknown shop");
    expect(none).toEqual({ receiptCount: 0, accounts: [] });
  });
});
