/**
 * T-352: the vehicle VAT audit queries (scripts/ops/vehicle-vat-queries.ts) parse and return the
 * expected rows against a real schema. Bills are classified from the posted journal debit lines
 * (not bill_line_items.account_id), split receipts are matched per treatment line, and a bill with
 * no readable journal is listed as unclassifiable instead of being dropped.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { auditCompany, type Q } from "../../scripts/ops/vehicle-vat-queries";
import { accountByCode, useHarness } from "./harness";

const h = useHarness();
const q: Q = { query: async (text, params) => ({ rows: await h.sql(text, params) }) };
const LABEL = "Motor vehicle for personal use: input VAT blocked (Art. 53)";

describe("T-352 vehicle VAT audit queries", () => {
  it("lists wrongly blocked bills and split receipts, and flags unreadable bills", async () => {
    const t = await h.createTenant();
    const cid = t.company.id;
    const motor = await accountByCode(t, "1250");
    const generic = (
      await h.sql<{ id: string }>(
        `SELECT id FROM accounts WHERE company_id = $1 AND type = 'expense' ORDER BY code LIMIT 1`,
        [cid]
      )
    )[0];

    const bill = async (opts: { journalAccountId?: string; vendorDefault?: boolean }) => {
      const id = randomUUID();
      await h.sql(
        `INSERT INTO vendor_bills (id, company_id, vendor_name, bill_number, bill_date, status,
                                   vat_amount, subtotal, total_amount, recoverable_vat_base)
         VALUES ($1, $2, 'Auto Dealer', $3, '2026-02-10', 'approved', 50, 1000, 1050, 0)`,
        [id, cid, `B-${id.slice(0, 4)}`]
      );
      // The line has a NULL account: posting resolved it (category map / vendor default / general
      // expense) and the journal is the record of the result.
      await h.sql(
        `INSERT INTO bill_line_items (bill_id, description, unit_price, amount, account_id)
         VALUES ($1, 'Car', 1000, 1000, NULL)`,
        [id]
      );
      if (opts.journalAccountId) {
        const je = randomUUID();
        await h.sql(
          `INSERT INTO journal_entries (id, company_id, entry_number, date, status, source, source_id, created_by)
           VALUES ($1, $2, $3, '2026-02-10', 'posted', 'bill', $4, $5)`,
          [je, cid, `JE-${je.slice(0, 6)}`, id, t.user.id]
        );
        await h.sql(
          `INSERT INTO journal_lines (entry_id, account_id, debit, credit) VALUES ($1, $2, 1050, 0)`,
          [je, opts.journalAccountId]
        );
      }
      return id;
    };

    const vehicleBill = await bill({ journalAccountId: motor.id });
    const plainBill = await bill({ journalAccountId: generic.id });
    const noJournalBill = await bill({});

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
    expect(out.bills.map((r) => r.documentId)).toEqual([vehicleBill]);
    expect(out.bills[0].accounts.map((a) => a.code)).toEqual(["1250"]);
    expect(Number(out.bills[0].vatBlocked)).toBe(50);
    expect(out.bills.map((r) => r.documentId)).not.toContain(plainBill);
    expect(out.unclassifiable.map((r) => r.documentId)).toEqual([noJournalBill]);
    expect(out.receipts.map((r) => r.documentId)).toEqual([splitReceipt]);
    expect(out.receipts[0].accounts.map((a) => a.code)).toEqual(["1250"]);
  });
});
