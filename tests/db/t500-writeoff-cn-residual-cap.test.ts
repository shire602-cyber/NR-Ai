/**
 * T-500: the write-off A/R leg and the credit-note A/R leg are capped at the ledger residual (T-494),
 * so 1040 closes at 0 in base and in EUR. Rate 0.5 makes each EUR 0.01 convert to 1 fil.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";
import { receivableOpenSql } from "../../server/reporting/settlement";
import { dubaiIso } from "../helpers/dates";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const daysAgo = (n: number) => dubaiIso(new Date(Date.now() - n * 86_400_000));
const RATE = 0.5;

async function withRate(t: Tenant) {
  const rr = await t.as.post(`${base(t)}/exchange-rates`, {
    fromCurrency: "EUR",
    toCurrency: "AED",
    rate: RATE,
    effectiveDate: daysAgo(60),
  });
  expect(rr.status, rr.text).toBe(201);
}

async function sentInvoice(t: Tenant, unitPrice: number) {
  const inv = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Globex",
    date: daysAgo(30),
    currency: "EUR",
    exchangeRate: RATE,
    lines: [
      { description: "Work", quantity: 1, unitPrice, vatRate: 0, vatSupplyType: "zero_rated" },
    ],
  });
  expect(inv.status, inv.text).toBe(200);
  const s = await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" });
  expect(s.status, s.text).toBe(200);
  return inv.body.id as string;
}

async function payer(t: Tenant, invoiceId: string) {
  const bank = await accountByCode(t, "1020");
  return async (amount: number) => {
    const r = await t.as.post(`${base(t)}/invoices/${invoiceId}/payments`, {
      date: daysAgo(1),
      amount,
      exchangeRate: RATE,
      paymentAccountId: bank.id,
      allowCredit: true,
    });
    expect(r.status, r.text).toBe(201);
    return r;
  };
}

/** Balance of one account (debit positive): base fils. */
async function net(t: Tenant, code: string) {
  const [r] = await h.sql<{ base: string }>(
    `SELECT COALESCE(SUM(ROUND(jl.debit * 100) - ROUND(jl.credit * 100)), 0)::text AS base
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE a.code = $2 AND je.status = 'posted' AND je.company_id = $1`,
    [t.company.id, code]
  );
  return { base: Number(r.base) };
}

/** Balance of 1040 for the tenant: base fils and EUR cents (debit positive). */
async function net1040(t: Tenant) {
  const [r] = await h.sql<{ base: string; foreign: string }>(
    `SELECT COALESCE(SUM(ROUND(jl.debit * 100) - ROUND(jl.credit * 100)), 0)::text AS base,
            COALESCE(SUM(ROUND(COALESCE(jl.foreign_debit, 0) * 100)
                       - ROUND(COALESCE(jl.foreign_credit, 0) * 100)), 0)::text AS foreign
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE a.code = '1040' AND je.status = 'posted' AND je.company_id = $1`,
    [t.company.id]
  );
  return { base: Number(r.base), foreign: Number(r.foreign) };
}

async function openOf(invoiceId: string) {
  const [row] = await h.sql<{ open: string; status: string }>(
    `SELECT ${receivableOpenSql("i")}::text AS open, i.status FROM invoices i WHERE i.id = $1`,
    [invoiceId]
  );
  return { open: Number(row.open), status: row.status };
}

describe("T-500 write-off and credit-note A/R legs are capped at the ledger residual", () => {
  it("write-off of the last EUR 0.01 after two rounded receipts: 1040 ends at 0 base and 0 EUR", async () => {
    const t = await h.createTenant({ name: "T500WriteOff" });
    await withRate(t);
    const invoiceId = await sentInvoice(t, 0.03); // A/R 2 fils
    const pay = await payer(t, invoiceId);
    await pay(0.01);
    await pay(0.01);
    expect(await net1040(t)).toEqual({ base: 0, foreign: 1 });
    const wo = await t.as.post(`${base(t)}/invoices/${invoiceId}/write-off`, {
      date: daysAgo(5),
      reason: "Uncollectable",
      amount: 0.01,
    });
    expect(wo.status, wo.text).toBe(201);
    expect(await net1040(t)).toEqual({ base: 0, foreign: 0 });
    expect((await openOf(invoiceId)).open).toBe(0);
    // Reinstating mirrors the foreign-only entry and restores the document balance.
    const re = await t.as.post(`${base(t)}/invoices/${invoiceId}/write-off/reinstate`, {
      date: daysAgo(3),
      reason: "Customer resumed payment",
    });
    expect(re.status, re.text).toBe(200);
    expect(await net1040(t)).toEqual({ base: 0, foreign: 1 });
    const reopened = await openOf(invoiceId);
    expect(reopened.open).toBeCloseTo(0.01, 5);
    expect(reopened.status).toBe("partial");
    await pay(0.01);
    expect(await net1040(t)).toEqual({ base: 0, foreign: 0 });
    expect((await openOf(invoiceId)).open).toBe(0);
  });

  it("an ordinary write-off with no rounding is unchanged", async () => {
    const t = await h.createTenant({ name: "T500Plain" });
    await withRate(t);
    const invoiceId = await sentInvoice(t, 10); // A/R 500 fils
    const wo = await t.as.post(`${base(t)}/invoices/${invoiceId}/write-off`, {
      date: daysAgo(5),
      reason: "Uncollectable",
      amount: 4,
    });
    expect(wo.status, wo.text).toBe(201);
    expect(await net1040(t)).toEqual({ base: 300, foreign: 600 });
    const full = await t.as.post(`${base(t)}/invoices/${invoiceId}/write-off`, {
      date: daysAgo(4),
      reason: "Rest",
    });
    expect(full.status, full.text).toBe(201);
    expect(await net1040(t)).toEqual({ base: 0, foreign: 0 });
    const [exp] = await h.sql<{ b: string }>(
      `SELECT COALESCE(SUM(ROUND(jl.debit * 100) - ROUND(jl.credit * 100)), 0)::text AS b
         FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
         JOIN accounts a ON a.id = jl.account_id
        WHERE a.code = '5120' AND je.company_id = $1 AND je.source = 'invoice_write_off'`,
      [t.company.id]
    );
    expect(Number(exp.b)).toBe(500);
  });

  it("a foreign credit note clearing a part-paid invoice: 1040 ends at 0 base and 0 EUR", async () => {
    const t = await h.createTenant({ name: "T500CreditNote" });
    await withRate(t);
    const invoiceId = await sentInvoice(t, 0.05); // A/R 3 fils
    const pay = await payer(t, invoiceId);
    await pay(0.01);
    await pay(0.01);
    expect(await net1040(t)).toEqual({ base: 1, foreign: 3 });
    const cn = await t.as.post(`${base(t)}/invoices/${invoiceId}/credit-note`, {});
    expect(cn.status, cn.text).toBe(201);
    expect(await net1040(t)).toEqual({ base: 0, foreign: 0 });
    expect((await openOf(invoiceId)).open).toBe(0);
    // The 1-fil rounding difference lands on realised FX gain (4090), which is not a supply.
    expect((await net(t, "4090")).base).toBe(-1);
    // VAT 201 and sales-by-product see only the document: the zero-rated invoice and its full
    // credit cancel to 0 in Box 4, with nothing in Box 1 and no missing-emirate issue.
    const { computeVat201 } = await import("../../server/tax/vat-engine");
    const vat = await computeVat201({
      companyId: t.company.id,
      from: daysAgo(40),
      to: daysAgo(-1),
      allowIncomplete: true,
    });
    const b = vat.boxesFils;
    expect(b.box4ZeroRatedAmount).toBe(0);
    expect(b.box1bDubaiAmount + b.box1bDubaiAdj + b.box1bDubaiVat).toBe(0);
    expect(vat.issues.filter((i) => i.code === "EMIRATE_MISSING")).toEqual([]);
    const { salesByProductService } = await import("../../server/reporting/sales-by-product");
    const report = await salesByProductService(t.company.id, {});
    expect(report.totals.amountAed).toBe(0);
    expect(report.totals.vatAed).toBe(0);
  });

  it("credit note with VAT where the residual exceeds the converted amount: loss on 5140, revenue and VAT debits equal the document", async () => {
    const t = await h.createTenant({ name: "T500CreditNoteLoss" });
    const R = 0.4;
    const rr = await t.as.post(`${base(t)}/exchange-rates`, {
      fromCurrency: "EUR",
      toCurrency: "AED",
      rate: R,
      effectiveDate: daysAgo(60),
    });
    expect(rr.status, rr.text).toBe(201);
    const inv = await t.as.post(`${base(t)}/invoices`, {
      customerName: "Globex",
      date: daysAgo(30),
      currency: "EUR",
      exchangeRate: R,
      lines: [{ description: "Work", quantity: 1, unitPrice: 0.3, vatRate: 5 }],
    });
    expect(inv.status, inv.text).toBe(200);
    const invoiceId = inv.body.id as string;
    const s = await t.as.patch(`/api/invoices/${invoiceId}/status`, { status: "sent" });
    expect(s.status, s.text).toBe(200);
    // EUR 0.32 total -> A/R 13 fils; revenue 12, VAT 1.
    const bank = await accountByCode(t, "1020");
    const p = await t.as.post(`${base(t)}/invoices/${invoiceId}/payments`, {
      date: daysAgo(1),
      amount: 0.06,
      exchangeRate: R,
      paymentAccountId: bank.id,
    });
    expect(p.status, p.text).toBe(201);
    expect(await net1040(t)).toEqual({ base: 11, foreign: 26 });
    const cn = await t.as.post(`${base(t)}/invoices/${invoiceId}/credit-note`, {});
    expect(cn.status, cn.text).toBe(201);
    // Open EUR 0.26 converts to 10 fils against a residual of 11: the A/R leg clears the residual.
    expect(await net1040(t)).toEqual({ base: 0, foreign: 0 });
    expect((await net(t, "5140")).base).toBe(1);
    expect((await net(t, "4090")).base).toBe(0);
    const [rev] = await h.sql<{ b: string; f: string }>(
      `SELECT COALESCE(SUM(ROUND(jl.debit * 100)), 0)::text AS b,
              COALESCE(SUM(ROUND(COALESCE(jl.foreign_debit, 0) * 100)), 0)::text AS f
         FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
         JOIN accounts a ON a.id = jl.account_id
        WHERE a.type = 'income' AND je.company_id = $1 AND je.source = 'invoice'
          AND je.source_id <> $2`,
      [t.company.id, invoiceId]
    );
    expect({ base: Number(rev.b), foreign: Number(rev.f) }).toEqual({ base: 12, foreign: 30 });
    const [vatDebit] = await h.sql<{ b: string; f: string }>(
      `SELECT COALESCE(SUM(ROUND(jl.debit * 100)), 0)::text AS b,
              COALESCE(SUM(ROUND(COALESCE(jl.foreign_debit, 0) * 100)), 0)::text AS f
         FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
         JOIN accounts a ON a.id = jl.account_id
        WHERE a.code = '2020' AND je.company_id = $1 AND je.source = 'invoice'
          AND je.source_id <> $2`,
      [t.company.id, invoiceId]
    );
    expect({ base: Number(vatDebit.b), foreign: Number(vatDebit.f) }).toEqual({
      base: 1,
      foreign: 2,
    });
  });

  it("a line whose revenue account is 4090 is still credited in VAT 201 and sales-by-product", async () => {
    const t = await h.createTenant({ name: "T500Revenue4090" });
    await withRate(t);
    const a4090 = (await accountByCode(t, "4090")).id;
    const inv = await t.as.post(`${base(t)}/invoices`, {
      customerName: "Globex",
      date: daysAgo(30),
      currency: "EUR",
      exchangeRate: RATE,
      placeOfSupplyEmirate: "dubai",
      lines: [
        { description: "Std", quantity: 1, unitPrice: 20, vatRate: 5, revenueAccountId: a4090 },
        {
          description: "Zero",
          quantity: 1,
          unitPrice: 10,
          vatRate: 0,
          vatSupplyType: "zero_rated",
        },
      ],
    });
    expect(inv.status, inv.text).toBe(200);
    const s = await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" });
    expect(s.status, s.text).toBe(200);
    const range = { companyId: t.company.id, from: daysAgo(40), to: daysAgo(-1) };
    const { computeVat201 } = await import("../../server/tax/vat-engine");
    const before = await computeVat201({ ...range, allowIncomplete: true });
    expect(before.boxesFils.box1bDubaiAmount).toBe(1000);
    expect(before.boxesFils.box4ZeroRatedAmount).toBe(500);
    const cn = await t.as.post(`${base(t)}/invoices/${inv.body.id}/credit-note`, {});
    expect(cn.status, cn.text).toBe(201);
    const after = await computeVat201({ ...range, allowIncomplete: true });
    const b = after.boxesFils;
    expect(b.box1bDubaiAmount + b.box1bDubaiAdj + b.box1bDubaiVat).toBe(0);
    expect(b.box4ZeroRatedAmount).toBe(0);
    const { salesByProductService } = await import("../../server/reporting/sales-by-product");
    const report = await salesByProductService(t.company.id, {});
    expect(report.totals.creditNoteCount).toBe(1);
    expect(report.totals.amountAed).toBe(0);
  });
});
