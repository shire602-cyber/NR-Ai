/**
 * T-494: the A/R residual behind the T-483 cap must include every source that moves an invoice's
 * A/R (write-offs, legacy credit notes, customer-credit applications), the cap also applies when a
 * customer credit is applied, and the rounding bound scales with the number of earlier settlements.
 *
 * Rate 0.5 makes every EUR 0.01 convert to 1 fil (0.005 rounded up), twice its true value, so the
 * ledger A/R runs out before the document does. Each case ends with the invoice closed to exactly 0
 * in base AND in EUR on 1040 (per-account balances; each tenant holds one open invoice).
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

describe("T-494 A/R residual covers every source", () => {
  it("write-off, then the final payment: closes at 0 in base and EUR", async () => {
    const t = await h.createTenant({ name: "T494WriteOff" });
    await withRate(t);
    const invoiceId = await sentInvoice(t, 0.03); // A/R 2 fils
    const wo = await t.as.post(`${base(t)}/invoices/${invoiceId}/write-off`, {
      date: daysAgo(5),
      reason: "Uncollectable",
      amount: 0.01, // EUR 0.01 -> 1 fil
    });
    expect(wo.status, wo.text).toBe(201);
    expect(await net1040(t)).toEqual({ base: 1, foreign: 2 });
    await (
      await payer(t, invoiceId)
    )(0.02);
    expect(await net1040(t)).toEqual({ base: 0, foreign: 0 });
    expect((await openOf(invoiceId)).open).toBe(0);
  });

  it("legacy credit note, then the final payment: closes at 0 in base and EUR", async () => {
    const t = await h.createTenant({ name: "T494LegacyCn" });
    await withRate(t);
    const invoiceId = await sentInvoice(t, 0.03); // A/R 2 fils
    // A posted legacy credit note (credit_notes row + its A/R journal): Dr 4010 1 fil, Cr 1040 1 fil.
    const [je] = await h.sql<{ id: string }>(
      `INSERT INTO journal_entries (company_id, entry_number, date, status, source, source_id, created_by, posted_by, posted_at)
       VALUES ($1, 'JE-LCN-494', $2, 'posted', 'credit_note', gen_random_uuid(), $3, $3, now())
       RETURNING id`,
      [t.company.id, `${daysAgo(10)}T08:00:00Z`, t.user.id]
    );
    await h.sql(
      `INSERT INTO journal_lines (entry_id, account_id, debit, credit, foreign_currency, foreign_credit, exchange_rate)
       SELECT $1, a.id, CASE WHEN a.code = '4010' THEN 0.01 ELSE 0 END,
              CASE WHEN a.code = '1040' THEN 0.01 ELSE 0 END,
              CASE WHEN a.code = '1040' THEN 'EUR' END,
              CASE WHEN a.code = '1040' THEN 0.01 END,
              CASE WHEN a.code = '1040' THEN 0.5 END
         FROM accounts a WHERE a.company_id = $2 AND a.code IN ('4010', '1040')`,
      [je.id, t.company.id]
    );
    await h.sql(
      `INSERT INTO credit_notes (company_id, number, customer_name, invoice_id, date, currency,
          subtotal, vat_amount, total, status, journal_entry_id)
       VALUES ($1, 'LCN-494', 'Globex', $2, $3, 'EUR', 0.01, 0, 0.01, 'issued', $4)`,
      [t.company.id, invoiceId, `${daysAgo(10)}T00:00:00Z`, je.id]
    );
    expect((await openOf(invoiceId)).open).toBeCloseTo(0.02, 5);
    expect(await net1040(t)).toEqual({ base: 1, foreign: 2 });
    await (
      await payer(t, invoiceId)
    )(0.02);
    expect(await net1040(t)).toEqual({ base: 0, foreign: 0 });
    expect((await openOf(invoiceId)).open).toBe(0);
  });

  it("customer-credit applications: the last one is capped at the residual, closes at 0", async () => {
    const t = await h.createTenant({ name: "T494CreditApply" });
    await withRate(t);
    // An overpayment on a first invoice parks EUR 0.09 as a customer credit (2055).
    const first = await sentInvoice(t, 0.01);
    await (
      await payer(t, first)
    )(0.1);
    const credits = await t.as.get(`${base(t)}/customer-credits`);
    const credit = credits.body.find((c: { sourceType: string }) => c.sourceType === "overpayment");
    expect(Number(credit.remaining)).toBeCloseTo(0.09, 5);

    const invoiceId = await sentInvoice(t, 0.03); // A/R 2 fils
    expect(await net1040(t)).toEqual({ base: 2, foreign: 3 });
    for (let i = 0; i < 3; i++) {
      const a = await t.as.post(`${base(t)}/customer-credits/${credit.id}/apply`, {
        invoiceId,
        amount: 0.01,
        date: daysAgo(2),
      });
      expect(a.status, a.text).toBe(201);
    }
    // 1 + 1 fil cleared the ledger A/R; the third application is a foreign-only A/R leg.
    expect(await net1040(t)).toEqual({ base: 0, foreign: 0 });
    expect((await openOf(invoiceId)).open).toBe(0);
  });

  it("more than 10 rounded part-payments: the bound scales, closes at 0 in base and EUR", async () => {
    const t = await h.createTenant({ name: "T494ManyParts" });
    await withRate(t);
    const invoiceId = await sentInvoice(t, 1); // A/R 50 fils
    const pay = await payer(t, invoiceId);
    for (let i = 0; i < 12; i++) await pay(0.01); // 12 fils cleared for EUR 0.12 (true 6)
    expect(await net1040(t)).toEqual({ base: 38, foreign: 88 });
    // Non-final EUR 0.87 converts to 44 fils against a residual of 38: a 6-fil gap, past the
    // flat 5-fil limit but within 5 + 12 settlements.
    await pay(0.87);
    expect(await net1040(t)).toEqual({ base: 0, foreign: 1 });
    await pay(0.01);
    expect(await net1040(t)).toEqual({ base: 0, foreign: 0 });
    expect((await openOf(invoiceId)).open).toBe(0);
  }, 120_000);

  it("write-off, reinstated, then the full payment: closes at 0 in base and EUR", async () => {
    const t = await h.createTenant({ name: "T494Reinstate" });
    await withRate(t);
    const invoiceId = await sentInvoice(t, 0.03); // A/R 2 fils
    const wo = await t.as.post(`${base(t)}/invoices/${invoiceId}/write-off`, {
      date: daysAgo(5),
      reason: "Uncollectable",
      amount: 0.01,
    });
    expect(wo.status, wo.text).toBe(201);
    const re = await t.as.post(`${base(t)}/invoices/${invoiceId}/write-off/reinstate`, {
      date: daysAgo(3),
      reason: "Customer resumed payment",
    });
    expect(re.status, re.text).toBe(200);
    expect(await net1040(t)).toEqual({ base: 2, foreign: 3 });
    await (
      await payer(t, invoiceId)
    )(0.03);
    expect(await net1040(t)).toEqual({ base: 0, foreign: 0 });
    expect((await openOf(invoiceId)).open).toBe(0);
  });
});
