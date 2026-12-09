/**
 * T-352: the vehicle VAT audit queries (scripts/ops/vehicle-vat-queries.ts) parse and return the
 * expected rows against a real schema. Bills are classified on the union of the posted journal's
 * non-VAT debit accounts and the bill line accounts (a stocked line is re-debited to Inventory),
 * split receipts are matched per treatment line, and a bill below full recovery that nothing
 * explains is listed as unclassifiable instead of being dropped.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { auditCompany, type Q } from "../../scripts/ops/vehicle-vat-queries";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();
const q: Q = { query: async (text, params) => ({ rows: await h.sql(text, params) }) };
const LABEL = "Motor vehicle for personal use: input VAT blocked (Art. 53)";

interface BillOpts {
  lineAccountId?: string | null;
  /** Debit account of the posted journal (cost line); omit for no journal. */
  journalAccountId?: string;
  /** Add an earlier journal on this account that has since been reversed. */
  reversedAccountId?: string;
  date?: string;
  currency?: string;
  exchangeRate?: string;
  vat?: number;
  recoverableBase?: number;
  recoverablePercent?: number;
}

async function insertEntry(
  t: Tenant,
  billId: string,
  date: string,
  costAccountId: string,
  extra: { kind?: string; reversedBy?: string | null; id?: string } = {}
) {
  const vatAcct = await accountByCode(t, "1050");
  const ap = await accountByCode(t, "2010");
  const je = extra.id ?? randomUUID();
  await h.sql(
    `INSERT INTO journal_entries (id, company_id, entry_number, date, status, source, source_id, created_by,
                                  entry_kind, reversed_by_entry_id)
     VALUES ($1, $2, $3, $4, 'posted', 'bill', $5, $6, $7, $8)`,
    [
      je,
      t.company.id,
      `JE-${je.slice(0, 8)}`,
      date,
      billId,
      t.user.id,
      extra.kind ?? "standard",
      extra.reversedBy ?? null,
    ]
  );
  // Balanced: Dr cost 1000, Dr input VAT 50, Cr A/P 1050.
  const lines: Array<[string, number, number]> = [
    [costAccountId, 1000, 0],
    [vatAcct.id, 50, 0],
    [ap.id, 0, 1050],
  ];
  for (const [acct, debit, credit] of lines)
    await h.sql(
      `INSERT INTO journal_lines (entry_id, account_id, debit, credit) VALUES ($1, $2, $3, $4)`,
      [je, acct, debit, credit]
    );
}

async function makeBill(t: Tenant, number: string, o: BillOpts = {}) {
  const id = randomUUID();
  const date = o.date ?? "2026-02-10";
  await h.sql(
    `INSERT INTO vendor_bills (id, company_id, vendor_name, bill_number, bill_date, status, currency,
                               exchange_rate, vat_amount, subtotal, total_amount, recoverable_vat_base,
                               recoverable_vat_percent)
     VALUES ($1, $2, 'Auto Dealer', $3, $4, 'approved', $5, $6, $7, 1000, 1050, $8, $9)`,
    [
      id,
      t.company.id,
      number,
      date,
      o.currency ?? "AED",
      o.exchangeRate ?? "1",
      o.vat ?? 50,
      o.recoverableBase ?? 0,
      o.recoverablePercent ?? 100,
    ]
  );
  await h.sql(
    `INSERT INTO bill_line_items (bill_id, description, unit_price, amount, account_id)
     VALUES ($1, 'Car', 1000, 1000, $2)`,
    [id, o.lineAccountId ?? null]
  );
  if (o.reversedAccountId) {
    const rev = randomUUID();
    // The reversal row must exist before the original can point at it.
    await insertEntry(t, id, date, o.reversedAccountId, { id: rev, kind: "reversal" });
    await insertEntry(t, id, date, o.reversedAccountId, { id: randomUUID(), reversedBy: rev });
  }
  if (o.journalAccountId) await insertEntry(t, id, date, o.journalAccountId);
  return id;
}

describe("T-352 vehicle VAT audit queries", () => {
  it("lists wrongly blocked bills and split receipts, and flags unexplained bills", async () => {
    const t = await h.createTenant();
    const cid = t.company.id;
    const motor = await accountByCode(t, "1250");
    const inventory = await accountByCode(t, "1070");
    const generic = (
      await h.sql<{ id: string }>(
        `SELECT id FROM accounts WHERE company_id = $1 AND type = 'expense' ORDER BY code LIMIT 1`,
        [cid]
      )
    )[0];

    const vehicleBill = await makeBill(t, "B-VEH", { journalAccountId: motor.id });
    const plainBill = await makeBill(t, "B-PLAIN", { journalAccountId: generic.id });
    const noJournalBill = await makeBill(t, "B-NOJE");
    // A 1250 journal that was reversed, then re-posted on a generic account: not a vehicle bill.
    const reversedBill = await makeBill(t, "B-REV", {
      reversedAccountId: motor.id,
      journalAccountId: generic.id,
    });
    // Stocked line on 1250: recovery was decided on 1250 but the journal debits Inventory.
    const stockedBill = await makeBill(t, "B-STOCK", {
      lineAccountId: motor.id,
      journalAccountId: inventory.id,
    });
    // Bill-level 50% recovery bypasses the rules at posting.
    const partialBill = await makeBill(t, "B-PCT", {
      journalAccountId: motor.id,
      recoverablePercent: 50,
      recoverableBase: 25,
    });
    // USD bill at 3.6725: VAT 50 USD = 183.63 AED, nothing recovered.
    const usdBill = await makeBill(t, "B-USD", {
      journalAccountId: motor.id,
      currency: "USD",
      exchangeRate: "3.6725",
    });
    // Declared return covering the bill date.
    const filedBill = await makeBill(t, "B-FILED", {
      journalAccountId: motor.id,
      date: "2025-11-15",
    });
    await h.sql(
      `INSERT INTO vat_returns (id, company_id, period_start, period_end, due_date, status, created_by)
       VALUES ($1, $2, '2025-10-01', '2025-12-31', '2026-01-28', 'filed', $3)`,
      [randomUUID(), cid, t.user.id]
    );
    const [ret] = await h.sql<{ id: string }>(`SELECT id FROM vat_returns WHERE company_id = $1`, [
      cid,
    ]);

    // Another tenant with a matching bill must not leak.
    const t2 = await h.createTenant();
    const otherBill = await makeBill(t2, "B-OTHER", {
      journalAccountId: (await accountByCode(t2, "1250")).id,
    });

    const receipt = async (posted: boolean) => {
      const id = randomUUID();
      await h.sql(
        `INSERT INTO receipts (id, company_id, merchant, invoice_number, date, amount, vat_amount, posted, uploaded_by)
         VALUES ($1, $2, 'Garage', $3, '2026-03-05', 210, 10, $4, $5)`,
        [id, cid, `R-${id.slice(0, 4)}`, posted, t.user.id]
      );
      const lines = [
        { accountId: generic.id, rule: "Entertainment: input VAT blocked" },
        { accountId: motor.id, rule: LABEL },
      ];
      await h.sql(
        `INSERT INTO receipt_vat_treatments (receipt_id, company_id, vat_base, recoverable_vat,
                                              non_recoverable_vat, rule_label, lines)
         VALUES ($1, $2, 10, 0, 10, $3, $4::jsonb)`,
        [id, cid, "Entertainment: input VAT blocked", JSON.stringify(lines)]
      );
      return id;
    };
    const splitReceipt = await receipt(true);
    await receipt(false);

    const out = await auditCompany(q, cid);
    expect(out.baseCurrency).toBe("AED");
    const ids = out.bills.map((r) => r.documentId);
    expect(new Set(ids)).toEqual(new Set([vehicleBill, stockedBill, usdBill, filedBill]));
    for (const not of [plainBill, reversedBill, partialBill, noJournalBill, otherBill])
      expect(ids).not.toContain(not);

    const byId = (id: string) => out.bills.find((r) => r.documentId === id)!;
    expect(byId(vehicleBill).accounts.map((a) => a.code)).toEqual(["1250"]);
    expect(byId(vehicleBill).accounts.map((a) => a.id)).toEqual([motor.id]);
    expect(byId(stockedBill).accounts.map((a) => a.id)).toEqual([motor.id]);
    expect(out.receipts[0].accounts.map((a) => a.id)).toEqual([motor.id]);
    expect(byId(vehicleBill).matchedByCategory).toBe(false);
    expect(Number(byId(vehicleBill).vatBlocked)).toBe(50);
    expect(byId(vehicleBill).inFiledVatReturn).toBe(false);
    // The stocked line is found through its line account; Inventory is not listed as wrong.
    expect(byId(stockedBill).accounts.map((a) => a.code)).toEqual(["1250"]);
    // Base-currency VAT: 50 USD at 3.6725.
    expect(Number(byId(usdBill).vatBlocked)).toBeCloseTo(183.63, 2);
    expect(byId(filedBill).inFiledVatReturn).toBe(true);
    expect(byId(filedBill).vatReturnIds).toEqual([ret.id]);

    // Nothing explains the reduced recovery on these: reviewed by hand, never dropped.
    const unc = out.unclassifiable.map((r) => r.documentId);
    expect(new Set(unc)).toEqual(new Set([plainBill, noJournalBill, reversedBill]));
    expect(out.receipts.map((r) => r.documentId)).toEqual([splitReceipt]);
    expect(out.receipts[0].accounts.map((a) => a.code)).toEqual(["1250"]);

    const out2 = await auditCompany(q, t2.company.id);
    expect(out2.bills.map((r) => r.documentId)).toEqual([otherBill]);
    expect(out2.bills.map((r) => r.documentId)).not.toContain(vehicleBill);
  });

  it("does not list a bill whose account is governed by a company rule on the account id", async () => {
    const t = await h.createTenant();
    const motor = await accountByCode(t, "1250");
    const ruled = await makeBill(t, "B-RULED", { journalAccountId: motor.id });
    // Same account, no rule: the control bill is wrongly blocked and must still be listed.
    const t2 = await h.createTenant();
    const control = await makeBill(t2, "B-CTRL", {
      journalAccountId: (await accountByCode(t2, "1250")).id,
    });
    await h.sql(
      `INSERT INTO vat_recovery_rules (company_id, match_type, match_value, recoverable_percent, label)
       VALUES ($1, 'account_id', $2, 0, 'Company rule: motor vehicle blocked')`,
      [t.company.id, motor.id]
    );

    const out = await auditCompany(q, t.company.id);
    const ids = out.bills.map((r) => r.documentId);
    expect(ids).not.toContain(ruled);
    // Governed by an explicit company rule, so it is explained, not unclassifiable.
    expect(out.unclassifiable.map((r) => r.documentId)).not.toContain(ruled);

    const out2 = await auditCompany(q, t2.company.id);
    expect(out2.bills.map((r) => r.documentId)).toEqual([control]);
    expect(out2.bills[0].accounts.map((a) => a.id)).toEqual([(await accountByCode(t2, "1250")).id]);
  });
});
