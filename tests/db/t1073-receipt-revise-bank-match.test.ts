/**
 * T-1073 item 4: revising a posted receipt reverses its journal, so it is refused while a bank
 * line is matched (active or pending) to that entry. Before, the revision went through and left
 * the bank line matched to a reversed entry.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();

async function postedReceipt(t: Tenant) {
  const expense = await accountByCode(t, "5010");
  const pay = await accountByCode(t, "1020");
  const [r] = await h.sql<{ id: string }>(
    `INSERT INTO receipts (company_id, merchant, date, amount, vat_amount, currency, account_id, uploaded_by)
     VALUES ($1, 'Stationery LLC', '2026-01-12', 100, 5, 'AED', $2, $3) RETURNING id`,
    [t.company.id, expense.id, t.user.id]
  );
  const posted = await t.as.post(`/api/receipts/${r.id}/post`, { paymentAccountId: pay.id });
  expect(posted.status, posted.text).toBe(200);
  return { id: r.id as string, entryId: posted.body.journalEntryId as string };
}

async function matchTo(t: Tenant, entryId: string, receiptId: string, status: string) {
  const [bt] = await h.sql<{ id: string }>(
    `INSERT INTO bank_transactions (company_id, transaction_date, description, amount)
     VALUES ($1, '2026-01-13', 'Stationery', -105) RETURNING id`,
    [t.company.id]
  );
  const [m] = await h.sql<{ id: string }>(
    `INSERT INTO bank_transaction_matches
       (company_id, bank_transaction_id, match_group_id, target_type, target_id, amount, journal_entry_id, status)
     VALUES ($1, $2, gen_random_uuid(), 'receipt', $3, 105, $4, $5) RETURNING id`,
    [t.company.id, bt.id, receiptId, entryId, status]
  );
  return m.id;
}

const revise = (t: Tenant, id: string) =>
  t.as.post(`/api/receipts/${id}/revise`, { reason: "Wrong merchant", merchant: "Paper Co LLC" });

async function entryCount(t: Tenant, id: string) {
  return (
    await h.sql(
      `SELECT 1 FROM journal_entries WHERE company_id = $1 AND source = 'receipt' AND source_id = $2`,
      [t.company.id, id]
    )
  ).length;
}

describe("T-1073 receipt revision and bank matches", () => {
  it.each(["active", "pending"])(
    "a %s bank match refuses the revision and changes nothing",
    async (status) => {
      const t = await h.createTenant();
      const { id, entryId } = await postedReceipt(t);
      await matchTo(t, entryId, id, status);
      const r = await revise(t, id);
      expect(r.status, r.text).toBe(409);
      expect(r.body.code).toBe("RECEIPT_BANK_MATCHED");
      expect(await entryCount(t, id)).toBe(1);
      const row = await h.sql<{ merchant: string; journal_entry_id: string }>(
        `SELECT merchant, journal_entry_id FROM receipts WHERE id = $1`,
        [id]
      );
      expect(row[0]).toEqual({ merchant: "Stationery LLC", journal_entry_id: entryId });
    }
  );

  it("after the match is reversed the revision works; an unmatched receipt is unaffected", async () => {
    const t = await h.createTenant();
    const { id, entryId } = await postedReceipt(t);
    const m = await matchTo(t, entryId, id, "active");
    expect((await revise(t, id)).status).toBe(409);
    await h.sql(`UPDATE bank_transaction_matches SET status = 'reversed' WHERE id = $1`, [m]);
    const ok = await revise(t, id);
    expect(ok.status, ok.text).toBe(200);
    expect(await entryCount(t, id)).toBeGreaterThan(1);

    const u = await h.createTenant();
    const plain = await postedReceipt(u);
    expect((await revise(u, plain.id)).status).toBe(200);
  });
});
