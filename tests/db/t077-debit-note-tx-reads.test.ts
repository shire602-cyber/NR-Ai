/**
 * T-077: createDebitNote read its bill, vendor, base currency, chart of accounts and product refs
 * from the pool even when the caller passed a ledger transaction (the inbound supplier credit
 * note conversion). With DB_POOL_MAX=1 (PGlite harness) that waits on the one connection the
 * caller holds and times out; on Postgres it reads outside the transaction. Every read now runs
 * on the supplied transaction.
 *
 * Pinned to a single-connection pool (set before the harness imports server/db.ts) so a read
 * that leaves the transaction waits on the connection the caller holds and times out.
 */
process.env.DB_POOL_MAX = "1";

import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { dubaiToday } from "../helpers/dates";

const h = useHarness();
const SUPPLIER_TRN = "100222333400003";
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function balance(t: Tenant, code: string): Promise<number> {
  const rows = await h.sql<{ n: string }>(
    `SELECT COALESCE(SUM(ROUND(jl.debit*100) - ROUND(jl.credit*100)), 0)::bigint AS n
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND a.code = $2`,
    [t.company.id, code]
  );
  return Number(rows[0].n);
}

async function approvedBill(t: Tenant, date: string) {
  const b = await t.as.post(`${base(t)}/bills`, {
    vendor_name: "Supplier LLC",
    vendor_trn: SUPPLIER_TRN,
    bill_number: `B-${Math.random().toString(36).slice(2, 8)}`,
    bill_date: date,
    due_date: "2026-12-31",
    line_items: [{ description: "Supplies", quantity: 1, unit_price: 1000, vat_rate: 5 }],
  });
  expect(b.status, b.text).toBe(200);
  const a = await t.as.post(`/api/bills/${b.body.id}/approve`, {});
  expect(a.status, a.text).toBe(200);
  return b.body as { id: string };
}

describe("T-077 debit note reads run on the caller's transaction", () => {
  it("posts a debit note inside a caller transaction (bill, vendor, accounts read through it)", async () => {
    const t = await h.createTenant({
      companyColumns: { trn_vat_number: "100000000000003", emirate: "dubai" },
    });
    const date = dubaiToday();
    const bill = await approvedBill(t, date);
    const apBefore = await balance(t, "2010");
    const vatBefore = await balance(t, "1050");

    const { withLedgerTx } = await import("../../server/ledger");
    const { createDebitNote } = await import("../../server/services/bill-payment.service");
    const { debitNoteCreateSchema } = await import("../../shared/validators/bills");
    const input = debitNoteCreateSchema.parse({
      bill_id: bill.id,
      note_date: date,
      reason: "T-077 credit",
      lines: [{ description: "Discount", amount: 100, vat_rate: 5 }],
    });

    // Pre-fix this never finished on the single-connection harness pool.
    const out = await withLedgerTx((tx) =>
      createDebitNote({ companyId: t.company.id, actorId: t.user.id, input, tx })
    );
    expect(out.journalEntryId).toBeTruthy();

    const notes = await h.sql<{ total: string; status: string }>(
      `SELECT total_amount::text AS total, status FROM vendor_debit_notes WHERE company_id = $1`,
      [t.company.id]
    );
    expect(notes).toHaveLength(1);
    expect(notes[0].total).toBe("105.00");
    // Dr A/P 105.00, Cr Input VAT 5.00 (and the expense line).
    expect(await balance(t, "2010")).toBe(apBefore + 10_500);
    expect(await balance(t, "1050")).toBe(vatBefore - 500);
  });

  it("creates a debit note through the route", async () => {
    const t = await h.createTenant({
      companyColumns: { trn_vat_number: "100000000000003", emirate: "dubai" },
    });
    const date = dubaiToday();
    const bill = await approvedBill(t, date);
    const dn = await t.as.post(`${base(t)}/debit-notes`, {
      bill_id: bill.id,
      note_date: date,
      reason: "T-077 route",
      lines: [{ description: "Discount", amount: 100, vat_rate: 5 }],
    });
    expect([200, 201], dn.text).toContain(dn.status);
    expect(await balance(t, "1050")).toBe(4_500);
  });

  async function inTx(t: Tenant, over: Record<string, unknown>) {
    const date = dubaiToday();
    const bill = await approvedBill(t, date);
    const { withLedgerTx } = await import("../../server/ledger");
    const { createDebitNote } = await import("../../server/services/bill-payment.service");
    const { debitNoteCreateSchema } = await import("../../shared/validators/bills");
    const input = debitNoteCreateSchema.parse({
      bill_id: bill.id,
      note_date: date,
      reason: "T-077",
      lines: [{ description: "Discount", amount: 100, vat_rate: 5, ...over }],
    });
    return withLedgerTx((tx) =>
      createDebitNote({ companyId: t.company.id, actorId: t.user.id, input, tx })
    );
  }

  const newTenant = () =>
    h.createTenant({ companyColumns: { trn_vat_number: "100000000000003", emirate: "dubai" } });

  it("a product line reads its ref ownership through the tx; a foreign tenant product is 404", async () => {
    const t = await newTenant();
    const other = await h.createSecondTenant();
    const product = async (companyId: string) =>
      (
        await h.sql<{ id: string }>(
          `INSERT INTO products (company_id, name, unit_price, vat_rate, product_type, track_inventory)
           VALUES ($1, 'Service item', 100, 0.05, 'service', false) RETURNING id`,
          [companyId]
        )
      )[0].id;
    const own = await product(t.company.id);
    const out = await inTx(t, { product_id: own });
    expect(out.journalEntryId).toBeTruthy();

    const foreign = await product(other.company.id);
    await expect(inTx(t, { product_id: foreign })).rejects.toMatchObject({
      statusCode: 404,
      code: "PRODUCT_NOT_FOUND",
    });
  });

  it("a missing general expense account is created on the tx and exists after commit", async () => {
    const t = await newTenant();
    await h.sql(`DELETE FROM accounts WHERE company_id = $1 AND code = '5000'`, [t.company.id]);
    const out = await inTx(t, {});
    expect(out.journalEntryId).toBeTruthy();
    const rows = await h.sql(`SELECT 1 FROM accounts WHERE company_id = $1 AND code = '5000'`, [
      t.company.id,
    ]);
    expect(rows).toHaveLength(1);
  });
});
