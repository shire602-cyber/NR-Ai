/**
 * T-429: a foreign-currency (USD) open invoice/bill is offered as a FLAGGED suggestion for an AED
 * bank line whose amount equals the document's open balance at its booking rate (base fils). It is
 * never auto-matched, a non-matching amount is not offered, and applying it without the document
 * amount and rate still fails (BANK_MATCH_AMOUNT_REQUIRED), so nothing is posted.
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
  return line;
}

/** USD 1,000 + 5% VAT = USD 1,050.00 open = AED 3,856.13 at 3.6725. */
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
  return { journals: Number(je.n), reconciled: tx.is_reconciled };
}

describe("T-429 foreign-currency documents as flagged suggestions", () => {
  it("offers a USD invoice for an AED line of the base amount, flagged and not auto-matched", async () => {
    const t = await h.createTenant({ name: "T429Inv" });
    await setRate(t, "USD", 3.6725);
    const invoiceId = await sentInvoice(t);
    const line = await bankLine(t, "AED", "3856.13", true);
    const before = await snapshot(t, line.id);

    const scan = await t.as.post(`${base(t)}/auto-reconcile`, {});
    expect(scan.status, scan.text).toBe(200);
    const m = (scan.body.matches as Array<Record<string, unknown>>).find(
      (x) => x.matchedId === invoiceId
    );
    expect(m).toMatchObject({
      bankTransactionId: line.id,
      matchedType: "invoice",
      foreignDocument: true,
      requiresRate: true,
      documentCurrency: "USD",
      documentOpenAmount: 1050,
      matchedAmount: 3856.13,
    });
    expect(scan.body.autoMatchedCount).toBe(0);
    expect(scan.body.manualReviewCount).toBe(1);

    const sug = await t.as.get(`${base(t)}/bank-statements/${line.id}/suggestions`);
    expect(sug.status, sug.text).toBe(200);
    expect(
      (sug.body as Array<Record<string, unknown>>).find((x) => x.matchedId === invoiceId)
    ).toMatchObject({ foreignDocument: true, requiresRate: true });

    // Applying it as a plain suggestion cannot post anything: the amount and rate are required.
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

  it("does not offer the USD invoice for a non-matching AED amount", async () => {
    const t = await h.createTenant({ name: "T429InvNo" });
    await setRate(t, "USD", 3.6725);
    const invoiceId = await sentInvoice(t);
    // 1,050.00 is the numeric USD amount, 3,856.00 is 13 fils off: neither is the base balance.
    const a = await bankLine(t, "AED", "1050.00", true);
    const scanA = await t.as.post(`${base(t)}/auto-reconcile`, {});
    expect(JSON.stringify(scanA.body)).not.toContain(invoiceId);
    const sugA = await t.as.get(`${base(t)}/bank-statements/${a.id}/suggestions`);
    expect(JSON.stringify(sugA.body)).not.toContain(invoiceId);
  });

  it("does not offer it for a third-currency bank line", async () => {
    const t = await h.createTenant({ name: "T429Third" });
    await setRate(t, "USD", 3.6725);
    const invoiceId = await sentInvoice(t);
    const line = await bankLine(t, "EUR", "3856.13", true);
    const sug = await t.as.get(`${base(t)}/bank-statements/${line.id}/suggestions`);
    expect(JSON.stringify(sug.body)).not.toContain(invoiceId);
  });

  it("offers a USD bill for an AED outflow of the base amount, flagged", async () => {
    const t = await h.createTenant({ name: "T429Bill" });
    await setRate(t, "USD", 3.6725);
    const billId = await approvedBill(t);
    const line = await bankLine(t, "AED", "3856.13", false);
    const sug = await t.as.get(`${base(t)}/bank-statements/${line.id}/suggestions`);
    expect(sug.status, sug.text).toBe(200);
    expect(
      (sug.body as Array<Record<string, unknown>>).find((x) => x.matchedId === billId)
    ).toMatchObject({
      matchedType: "bill",
      foreignDocument: true,
      requiresRate: true,
      documentCurrency: "USD",
      documentOpenAmount: 1050,
      matchedAmount: 3856.13,
    });
    const scan = await t.as.post(`${base(t)}/auto-reconcile`, {});
    expect(scan.body.autoMatchedCount).toBe(0);
  });
});
