/**
 * T-532: matching a bank statement line dated in the future (a mistyped year) is refused with
 * 422 BANK_LINE_DATE_IN_FUTURE before any write, for bills and invoices. A line dated today
 * still matches and settles.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";
import { dubaiIso } from "../helpers/dates";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const today = () => dubaiIso(new Date());
const yearAhead = () => `${Number(today().slice(0, 4)) + 1}${today().slice(4)}`;
const daysAgo = (n: number) => dubaiIso(new Date(Date.now() - n * 86_400_000));

async function setup() {
  const t = await h.createTenant({ name: "T532" });
  const co = await t.as.patch(base(t), {
    trnVatNumber: "100123456700003",
    vatRegistered: true,
    emirate: "dubai",
  });
  expect(co.status, co.text).toBe(200);
  const bank = await t.as.post(`${base(t)}/bank-accounts`, {
    nameEn: "Main current",
    bankName: "Emirates NBD",
    currency: "AED",
  });
  expect(bank.status, bank.text).toBe(201);
  return { t, bankId: bank.body.id as string };
}

async function newBill(t: Tenant) {
  const created = await t.as.post(`${base(t)}/bills`, {
    vendor_name: "Acme Hosting LLC",
    vendor_trn: "100000000000003",
    bill_number: `B-${randomUUID().slice(0, 6)}`,
    bill_date: daysAgo(20),
    due_date: daysAgo(-10),
    line_items: [{ description: "Hosting", quantity: 1, unit_price: 1000, vat_rate: 5 }],
  });
  expect(created.status, created.text).toBe(200);
  const billId = created.body.id as string;
  const appr = await t.as.post(`/api/bills/${billId}/approve`, {});
  expect(appr.status, appr.text).toBe(200);
  return billId;
}

async function newInvoice(t: Tenant) {
  const inv = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Globex",
    date: daysAgo(20),
    currency: "AED",
    lines: [{ description: "Work", quantity: 1, unitPrice: 1000, vatRate: 5 }],
  });
  expect(inv.status, inv.text).toBe(200);
  const s = await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" });
  expect(s.status, s.text).toBe(200);
  return inv.body.id as string;
}

async function importLine(t: Tenant, bankId: string, date: string, debit: boolean) {
  const row = debit ? `${date},LINE,1050.00,` : `${date},LINE,,1050.00`;
  const imp = await t.as.post(`${base(t)}/bank-statements/import`, {
    bankAccountId: bankId,
    csvContent: `Date,Description,Debit,Credit\n${row}`,
    acknowledgeAmbiguity: true,
  });
  expect(imp.status, imp.text).toBe(201);
  const list = await t.as.get(`${base(t)}/bank-statements/transactions?bankAccountId=${bankId}`);
  return list.body[0].id as string;
}

async function glBalance(t: Tenant, code: string) {
  const [r] = await h.sql<{ b: string }>(
    `SELECT COALESCE(SUM(jl.debit - jl.credit), 0)::text AS b
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE a.company_id = $1 AND a.code = $2 AND je.status = 'posted'`,
    [t.company.id, code]
  );
  return Number(r.b);
}

async function lineState(lineId: string) {
  const [r] = await h.sql<{ is_reconciled: boolean; m: string }>(
    `SELECT is_reconciled,
            (SELECT count(*) FROM bank_transaction_matches WHERE bank_transaction_id = $1)::text AS m
       FROM bank_transactions WHERE id = $1`,
    [lineId]
  );
  return r;
}

describe("T-532 bank match refuses future-dated lines", () => {
  it("bill: line a year ahead -> 422, nothing written", async () => {
    const { t, bankId } = await setup();
    const billId = await newBill(t);
    const lineId = await importLine(t, bankId, yearAhead(), true);
    const before = await glBalance(t, "2010");
    const m = await t.as.post(`${base(t)}/bank-statements/${lineId}/match`, {
      matchedType: "bill",
      matchedId: billId,
    });
    expect(m.status, m.text).toBe(422);
    expect(m.body.code).toBe("BANK_LINE_DATE_IN_FUTURE");
    const pays = await h.sql(`SELECT id FROM bill_payments WHERE bill_id = $1`, [billId]);
    expect(pays).toHaveLength(0);
    const [bill] = await h.sql<{ status: string }>(
      `SELECT status FROM vendor_bills WHERE id = $1`,
      [billId]
    );
    expect(bill.status).not.toBe("paid");
    const st = await lineState(lineId);
    expect(st.is_reconciled).toBe(false);
    expect(st.m).toBe("0");
    expect(await glBalance(t, "2010")).toBe(before);
  });

  it("invoice: line a year ahead -> 422, nothing written", async () => {
    const { t, bankId } = await setup();
    const invoiceId = await newInvoice(t);
    const lineId = await importLine(t, bankId, yearAhead(), false);
    const before = await glBalance(t, "1040");
    const m = await t.as.post(`${base(t)}/bank-statements/${lineId}/match`, {
      matchedType: "invoice",
      matchedId: invoiceId,
    });
    expect(m.status, m.text).toBe(422);
    expect(m.body.code).toBe("BANK_LINE_DATE_IN_FUTURE");
    const pays = await h.sql(`SELECT id FROM invoice_payments WHERE invoice_id = $1`, [invoiceId]);
    expect(pays).toHaveLength(0);
    const st = await lineState(lineId);
    expect(st.is_reconciled).toBe(false);
    expect(st.m).toBe("0");
    expect(await glBalance(t, "1040")).toBe(before);
  });

  it("line dated today still matches and settles", async () => {
    const { t, bankId } = await setup();
    const billId = await newBill(t);
    const lineId = await importLine(t, bankId, today(), true);
    const m = await t.as.post(`${base(t)}/bank-statements/${lineId}/match`, {
      matchedType: "bill",
      matchedId: billId,
    });
    expect(m.status, m.text).toBe(201);
    const pays = await h.sql(`SELECT id FROM bill_payments WHERE bill_id = $1`, [billId]);
    expect(pays).toHaveLength(1);
    expect(await glBalance(t, "2010")).toBe(0);
  });

  it("boundary: tomorrow is accepted, the day after is refused", async () => {
    const { t, bankId } = await setup();
    const billId = await newBill(t);
    const dayAfter = await importLine(t, bankId, daysAgo(-2), true);
    const refused = await t.as.post(`${base(t)}/bank-statements/${dayAfter}/match`, {
      matchedType: "bill",
      matchedId: billId,
    });
    expect(refused.status, refused.text).toBe(422);
    expect(refused.body.code).toBe("BANK_LINE_DATE_IN_FUTURE");
    await h.sql(`DELETE FROM bank_transactions WHERE id = $1`, [dayAfter]);
    const tomorrow = await importLine(t, bankId, daysAgo(-1), true);
    const ok = await t.as.post(`${base(t)}/bank-statements/${tomorrow}/match`, {
      matchedType: "bill",
      matchedId: billId,
    });
    expect(ok.status, ok.text).toBe(201);
  });

  it("split: future line is refused", async () => {
    const { t, bankId } = await setup();
    const billId = await newBill(t);
    const lineId = await importLine(t, bankId, yearAhead(), true);
    const m = await t.as.post(`${base(t)}/bank-statements/${lineId}/match`, {
      allocations: [{ type: "bill", id: billId, amount: "1050.00" }],
    });
    expect(m.status, m.text).toBe(422);
    expect(m.body.code).toBe("BANK_LINE_DATE_IN_FUTURE");
    const pays = await h.sql(`SELECT id FROM bill_payments WHERE bill_id = $1`, [billId]);
    expect(pays).toHaveLength(0);
  });

  it("create-entry on a future line is refused, no journal written", async () => {
    const { t, bankId } = await setup();
    const lineId = await importLine(t, bankId, yearAhead(), true);
    const expense = await accountByCode(t, "5000");
    const [before] = await h.sql<{ n: string }>(
      `SELECT count(*)::text AS n FROM journal_entries WHERE company_id = $1`,
      [t.company.id]
    );
    const r = await t.as.post(`${base(t)}/bank-statements/${lineId}/create-entry`, {
      accountId: expense.id,
      memo: "Typo date",
    });
    expect(r.status, r.text).toBe(422);
    expect(r.body.code).toBe("BANK_LINE_DATE_IN_FUTURE");
    const [after] = await h.sql<{ n: string }>(
      `SELECT count(*)::text AS n FROM journal_entries WHERE company_id = $1`,
      [t.company.id]
    );
    expect(after.n).toBe(before.n);
    expect((await lineState(lineId)).is_reconciled).toBe(false);
  });
});
