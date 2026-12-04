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
  });
});
