/**
 * T-419: a base-currency (AED) bank line matched to a foreign-currency (USD) invoice or bill must
 * state the document-currency amount; before the fix the line amount (AED) was recorded as a USD
 * payment (AED 1,050.00 line -> "USD 1,050" paid, bank GL debited 3,856.13 for a 1,050.00 line).
 * Missing amount -> 422 BANK_MATCH_AMOUNT_REQUIRED; amount x rate that is not the line -> 409
 * BANK_MATCH_AMOUNT_MISMATCH; auto-reconcile never offers a cross-currency candidate.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { dubaiIso } from "../helpers/dates";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const daysAgo = (n: number) => dubaiIso(new Date(Date.now() - n * 86_400_000));
const TRN = "100000000000003";

async function setRate(t: Tenant, from: string, rate: number) {
  const r = await t.as.post(`${base(t)}/exchange-rates`, {
    fromCurrency: from,
    toCurrency: "AED",
    rate,
    effectiveDate: daysAgo(60),
  });
  expect(r.status, r.text).toBe(201);
}

async function bankLine(t: Tenant, currency: string, amount: string, inflow: boolean) {
  const ba = await t.as.post(`${base(t)}/bank-accounts`, {
    nameEn: `${currency} current`,
    bankName: "FAB",
    currency,
  });
  expect(ba.status, ba.text).toBe(201);
  const desc = `LINE ${currency} ${amount}`;
  const row = inflow ? `${daysAgo(2)},${desc},,${amount}` : `${daysAgo(2)},${desc},${amount},`;
  const imp = await t.as.post(`${base(t)}/bank-statements/import`, {
    bankAccountId: ba.body.id,
    csvContent: `Date,Description,Debit,Credit\n${row}`,
    acknowledgeAmbiguity: true,
  });
  expect(imp.status, imp.text).toBe(201);
  const list = await t.as.get(
    `${base(t)}/bank-statements/transactions?bankAccountId=${ba.body.id}`
  );
  const line = (list.body as Array<{ id: string; description: string }>).find(
    (l) => l.description === desc
  );
  if (!line) throw new Error("line not imported");
  return { line, glAccountId: ba.body.glAccountId as string };
}

/** USD 1,000 + 5% VAT = USD 1,050.00 open. */
async function sentInvoice(t: Tenant) {
  const inv = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Globex",
    date: daysAgo(30),
    currency: "USD",
    exchangeRate: 3.6725,
    lines: [{ description: "Work", quantity: 1, unitPrice: 1000, vatRate: 5 }],
  });
  expect(inv.status, inv.text).toBe(200);
  const s = await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" });
  expect(s.status, s.text).toBe(200);
  return inv.body.id as string;
}

/** USD bill of 1,000 + 5% VAT = USD 1,050.00 payable. */
async function approvedBill(t: Tenant) {
  const b = await t.as.post(`${base(t)}/bills`, {
    vendor_name: "Acme Hosting LLC",
    vendor_trn: TRN,
    bill_number: `B-${Math.random().toString(36).slice(2, 8)}`,
    bill_date: daysAgo(30),
    due_date: daysAgo(-10),
    currency: "USD",
    exchange_rate: "3.6725",
    line_items: [{ description: "Hosting", quantity: 1, unit_price: 1000, vat_rate: 5 }],
  });
  expect(b.status, b.text).toBe(200);
  const a = await t.as.post(`/api/bills/${b.body.id}/approve`, {});
  expect(a.status, a.text).toBe(200);
  return b.body.id as string;
}

async function snapshot(t: Tenant, lineId: string) {
  const [je] = await h.sql<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM journal_entries WHERE company_id = $1`,
    [t.company.id]
  );
  const [tx] = await h.sql<{ is_reconciled: boolean }>(
    `SELECT is_reconciled FROM bank_transactions WHERE id = $1`,
    [lineId]
  );
  const [ip] = await h.sql<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM invoice_payments ip JOIN invoices i ON i.id = ip.invoice_id WHERE i.company_id = $1`,
    [t.company.id]
  );
  const [bp] = await h.sql<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM bill_payments bp JOIN vendor_bills vb ON vb.id = bp.bill_id WHERE vb.company_id = $1`,
    [t.company.id]
  );
  return {
    journals: Number(je.n),
    reconciled: tx.is_reconciled,
    invoicePayments: Number(ip.n),
    billPayments: Number(bp.n),
  };
}

async function bankDebitCredit(t: Tenant, glAccountId: string) {
  const [row] = await h.sql<{ d: string; c: string }>(
    `SELECT COALESCE(SUM(ROUND(jl.debit * 100)),0)::text AS d, COALESCE(SUM(ROUND(jl.credit * 100)),0)::text AS c
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
      WHERE je.company_id = $1 AND jl.account_id = $2`,
    [t.company.id, glAccountId]
  );
  return { debit: Number(row.d), credit: Number(row.c) };
}

describe("T-419 invoice: AED line vs USD invoice", () => {
  it("refuses a match with no amount (422) and posts nothing", async () => {
    const t = await h.createTenant({ name: "T419InvNoAmt" });
    await setRate(t, "USD", 3.6725);
    const invoiceId = await sentInvoice(t);
    // AED 1,050.00 is numerically the USD 1,050 open balance: the old code paid the invoice.
    const { line } = await bankLine(t, "AED", "1050.00", true);
    const before = await snapshot(t, line.id);
    const r = await t.as.post(`${base(t)}/bank-statements/${line.id}/match`, {
      matchedType: "invoice",
      matchedId: invoiceId,
    });
    expect(r.status, r.text).toBe(422);
    expect(r.body.code).toBe("BANK_MATCH_AMOUNT_REQUIRED");
    expect(await snapshot(t, line.id)).toEqual(before);
    const [inv] = await h.sql<{ status: string }>(`SELECT status FROM invoices WHERE id = $1`, [
      invoiceId,
    ]);
    expect(inv.status).toBe("sent");
  });

  it("books the right amounts with the document amount and a correct explicit rate", async () => {
    const t = await h.createTenant({ name: "T419InvOk" });
    await setRate(t, "USD", 3.6725);
    const invoiceId = await sentInvoice(t);
    const { line, glAccountId } = await bankLine(t, "AED", "3856.13", true);
    const r = await t.as.post(`${base(t)}/bank-statements/${line.id}/match`, {
      matchedType: "invoice",
      matchedId: invoiceId,
      amount: 1050,
      exchangeRate: 3.6725,
    });
    expect(r.status, r.text).toBe(201);
    expect(await bankDebitCredit(t, glAccountId)).toEqual({ debit: 385613, credit: 0 });
    const [inv] = await h.sql<{ status: string }>(`SELECT status FROM invoices WHERE id = $1`, [
      invoiceId,
    ]);
    expect(inv.status).toBe("paid");
  });

  it("books the right amounts with no explicit rate (company rate)", async () => {
    const t = await h.createTenant({ name: "T419InvImplicit" });
    await setRate(t, "USD", 3.6725);
    const invoiceId = await sentInvoice(t);
    const { line, glAccountId } = await bankLine(t, "AED", "3856.13", true);
    const r = await t.as.post(`${base(t)}/bank-statements/${line.id}/match`, {
      matchedType: "invoice",
      matchedId: invoiceId,
      amount: 1050,
    });
    expect(r.status, r.text).toBe(201);
    expect((await bankDebitCredit(t, glAccountId)).debit).toBe(385613);
  });

  it("refuses amount x rate that is not the line (409) and posts nothing", async () => {
    const t = await h.createTenant({ name: "T419InvMismatch" });
    await setRate(t, "USD", 3.6725);
    const invoiceId = await sentInvoice(t);
    const { line } = await bankLine(t, "AED", "3856.13", true);
    const before = await snapshot(t, line.id);
    const r = await t.as.post(`${base(t)}/bank-statements/${line.id}/match`, {
      matchedType: "invoice",
      matchedId: invoiceId,
      amount: 1000, // 1,000 x 3.6725 = 3,672.50, not the 3,856.13 line
      exchangeRate: 3.6725,
    });
    expect(r.status, r.text).toBe(409);
    expect(r.body.code).toBe("BANK_MATCH_AMOUNT_MISMATCH");
    expect(await snapshot(t, line.id)).toEqual(before);
  });

  it("refuses amount x rate that is off the line by 1 fils (no tolerance) and posts nothing", async () => {
    const t = await h.createTenant({ name: "T419InvOffByOne" });
    await setRate(t, "USD", 3.6725);
    const invoiceId = await sentInvoice(t);
    // 1,050 x 3.6725 = 3,856.125 posts as 3,856.13; a 3,856.12 or 3,856.14 line must not match.
    for (const amountText of ["3856.12", "3856.14"]) {
      const { line } = await bankLine(t, "AED", amountText, true);
      const before = await snapshot(t, line.id);
      const r = await t.as.post(`${base(t)}/bank-statements/${line.id}/match`, {
        matchedType: "invoice",
        matchedId: invoiceId,
        amount: 1050,
        exchangeRate: 3.6725,
      });
      expect(r.status, r.text).toBe(409);
      expect(r.body.code).toBe("BANK_MATCH_AMOUNT_MISMATCH");
      expect(await snapshot(t, line.id)).toEqual(before);
    }
  });

  it("refuses a split that includes the USD invoice (422)", async () => {
    const t = await h.createTenant({ name: "T419InvSplit" });
    await setRate(t, "USD", 3.6725);
    const invoiceId = await sentInvoice(t);
    const { line } = await bankLine(t, "AED", "3856.13", true);
    const before = await snapshot(t, line.id);
    const r = await t.as.post(`${base(t)}/bank-statements/${line.id}/match`, {
      allocations: [{ type: "invoice", id: invoiceId, amount: 3856.13 }],
    });
    expect(r.status, r.text).toBe(422);
    expect(r.body.code).toBe("BANK_MATCH_SPLIT_FOREIGN");
    expect(await snapshot(t, line.id)).toEqual(before);
  });
});

describe("T-419 bill: AED line vs USD bill", () => {
  it("refuses no amount (422), a mismatch (409), and books a correct match", async () => {
    const t = await h.createTenant({ name: "T419Bill" });
    await setRate(t, "USD", 3.6725);
    const billId = await approvedBill(t);
    const { line, glAccountId } = await bankLine(t, "AED", "3856.13", false);
    const before = await snapshot(t, line.id);

    const none = await t.as.post(`${base(t)}/bank-statements/${line.id}/match`, {
      matchedType: "bill",
      matchedId: billId,
    });
    expect(none.status, none.text).toBe(422);
    expect(none.body.code).toBe("BANK_MATCH_AMOUNT_REQUIRED");

    const bad = await t.as.post(`${base(t)}/bank-statements/${line.id}/match`, {
      matchedType: "bill",
      matchedId: billId,
      amount: 1000,
      exchangeRate: 3.6725,
    });
    expect(bad.status, bad.text).toBe(409);
    expect(bad.body.code).toBe("BANK_MATCH_AMOUNT_MISMATCH");
    expect(await snapshot(t, line.id)).toEqual(before);

    const ok = await t.as.post(`${base(t)}/bank-statements/${line.id}/match`, {
      matchedType: "bill",
      matchedId: billId,
      amount: 1050,
      exchangeRate: 3.6725,
    });
    expect(ok.status, ok.text).toBe(201);
    expect(await bankDebitCredit(t, glAccountId)).toEqual({ debit: 0, credit: 385613 });
  });

  it("refuses a bill amount x rate that is off the line by 1 fils", async () => {
    const t = await h.createTenant({ name: "T419BillOffByOne" });
    await setRate(t, "USD", 3.6725);
    const billId = await approvedBill(t);
    const { line } = await bankLine(t, "AED", "3856.14", false);
    const before = await snapshot(t, line.id);
    const r = await t.as.post(`${base(t)}/bank-statements/${line.id}/match`, {
      matchedType: "bill",
      matchedId: billId,
      amount: 1050,
      exchangeRate: 3.6725,
    });
    expect(r.status, r.text).toBe(409);
    expect(r.body.code).toBe("BANK_MATCH_AMOUNT_MISMATCH");
    expect(await snapshot(t, line.id)).toEqual(before);
  });

  it("refuses a EUR bank line against a USD bill (T-374 guard)", async () => {
    const t = await h.createTenant({ name: "T419EurBill" });
    await setRate(t, "USD", 3.6725);
    await setRate(t, "EUR", 4.0);
    const billId = await approvedBill(t);
    const { line } = await bankLine(t, "EUR", "900.00", false);
    const before = await snapshot(t, line.id);
    const r = await t.as.post(`${base(t)}/bank-statements/${line.id}/match`, {
      matchedType: "bill",
      matchedId: billId,
      amount: 1050,
    });
    expect(r.status, r.text).toBe(409);
    expect(r.body.code).toBe("BANK_MATCH_CURRENCY_MISMATCH");
    expect(await snapshot(t, line.id)).toEqual(before);
  });
});

describe("T-419 auto-reconcile", () => {
  it("does not offer or apply an AED line against a numerically equal USD invoice", async () => {
    const t = await h.createTenant({ name: "T419Auto" });
    await setRate(t, "USD", 3.6725);
    const invoiceId = await sentInvoice(t);
    const { line } = await bankLine(t, "AED", "1050.00", true);
    const before = await snapshot(t, line.id);

    const scan = await t.as.post(`${base(t)}/auto-reconcile`, {});
    expect(scan.status, scan.text).toBe(200);
    expect(JSON.stringify(scan.body)).not.toContain(invoiceId);

    // Even a hand-built apply cannot book it without the document amount.
    const apply = await t.as.post(`${base(t)}/auto-reconcile/apply`, {
      matches: [{ bankTransactionId: line.id, matchedType: "invoice", matchedId: invoiceId }],
    });
    expect(apply.status, apply.text).toBe(200);
    expect(apply.body.applied).toBe(0);
    expect(apply.body.results[0]).toMatchObject({
      status: "error",
      code: "BANK_MATCH_AMOUNT_REQUIRED",
    });
    expect(await snapshot(t, line.id)).toEqual(before);
  });
});
