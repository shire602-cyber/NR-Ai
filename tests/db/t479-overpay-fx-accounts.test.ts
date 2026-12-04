/**
 * T-479: a same-rate overpayment on a foreign invoice must not fail with REALISED_FX_ACCOUNT_MISSING.
 * T-472 rounds each payment leg half-up on its own, so at the SAME rate the bank leg
 * hu((a+c) x r) can differ by 1 fil from A/R hu(a x r) + credit hu(c x r). The residual goes to
 * FX gain/loss, so the FX accounts must be loaded whenever there is a customer credit.
 *
 * Amounts (rate 3.6725, invoice USD 86.00 = 8600 cents):
 *  - pay 86.01: bank hu(8601 x 3.6725) = 31587, A/R 31584, credit hu(1 x 3.6725) = 4 -> 1 fil FX loss.
 *  - pay 86.02: bank 31591, A/R 31584, credit hu(2 x 3.6725) = 7 -> no residual, no FX line.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";
import { mulRate } from "../../shared/money";
import { receivableOpenSql } from "../../server/reporting/settlement";
import { dubaiIso } from "../helpers/dates";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const daysAgo = (n: number) => dubaiIso(new Date(Date.now() - n * 86_400_000));
const RATE = 3.6725;

async function sentInvoice(t: Tenant) {
  const r = await t.as.post(`${base(t)}/exchange-rates`, {
    fromCurrency: "USD",
    toCurrency: "AED",
    rate: RATE,
    effectiveDate: daysAgo(60),
  });
  expect(r.status, r.text).toBe(201);
  const inv = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Globex",
    date: daysAgo(30),
    currency: "USD",
    exchangeRate: RATE,
    lines: [
      { description: "Work", quantity: 1, unitPrice: 86, vatRate: 0, vatSupplyType: "zero_rated" },
    ],
  });
  expect(inv.status, inv.text).toBe(200);
  const s = await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" });
  expect(s.status, s.text).toBe(200);
  return inv.body.id as string;
}

async function pay(t: Tenant, invoiceId: string, amount: number) {
  const bank = await accountByCode(t, "1020");
  return t.as.post(`${base(t)}/invoices/${invoiceId}/payments`, {
    date: daysAgo(1),
    amount,
    exchangeRate: RATE,
    paymentAccountId: bank.id,
    allowCredit: true,
  });
}

async function netAr(t: Tenant, invoiceId: string) {
  const [ar] = await h.sql<{ net: string }>(
    `SELECT COALESCE(SUM(ROUND(jl.debit * 100) - ROUND(jl.credit * 100)), 0)::text AS net
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE a.code = '1040' AND je.status = 'posted' AND je.company_id = $2
        AND je.source IN ('invoice', 'payment') AND je.source_id = $1`,
    [invoiceId, t.company.id]
  );
  return Number(ar.net);
}

async function settled(invoiceId: string) {
  const [row] = await h.sql<{ open: string; status: string }>(
    `SELECT ${receivableOpenSql("i")}::text AS open, i.status FROM invoices i WHERE i.id = $1`,
    [invoiceId]
  );
  return { open: Number(row.open), status: row.status };
}

async function legs(invoiceId: string) {
  const rows = await h.sql<{ code: string; d: string; c: string }>(
    `SELECT a.code, SUM(ROUND(jl.debit * 100))::text AS d, SUM(ROUND(jl.credit * 100))::text AS c
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.source = 'payment' AND je.source_id = $1 AND je.status = 'posted'
      GROUP BY a.code`,
    [invoiceId]
  );
  const get = (code: string, side: "d" | "c") =>
    Number(rows.find((r) => r.code === code)?.[side] ?? 0);
  return {
    bank: get("1020", "d"),
    ar: get("1040", "c"),
    credit2055: get("2055", "c"),
    fxGain: get("4090", "c"),
    fxLoss: get("5140", "d"),
    debit: rows.reduce((s, r) => s + Number(r.d), 0),
    credit: rows.reduce((s, r) => s + Number(r.c), 0),
    codes: rows.map((r) => r.code),
  };
}

describe("T-479 same-rate overpayment loads the FX accounts", () => {
  it("the chosen amounts really round apart (guards the test itself)", () => {
    expect(mulRate(8601, RATE)).not.toBe(mulRate(8600, RATE) + mulRate(1, RATE));
    expect(mulRate(8602, RATE)).toBe(mulRate(8600, RATE) + mulRate(2, RATE));
  });

  it("USD 86.01 on an 86.00 invoice posts, balances, and puts the 1 fil residual on FX loss", async () => {
    const t = await h.createTenant({ name: "T479Residual" });
    const invoiceId = await sentInvoice(t);
    const r = await pay(t, invoiceId, 86.01);
    expect(r.status, r.text).toBe(201);
    const l = await legs(invoiceId);
    expect(l.bank).toBe(31587);
    expect(l.ar).toBe(31584);
    expect(l.credit2055).toBe(4);
    expect(l.fxLoss).toBe(1);
    expect(l.fxGain).toBe(0);
    expect(l.debit).toBe(l.credit);
    // Settlement tie: 1040 nets to 0, the invoice is paid, and the overpayment is a credit.
    expect(await netAr(t, invoiceId)).toBe(0);
    expect(await settled(invoiceId)).toEqual({ open: 0, status: "paid" });
    const credits = await h.sql<{ amount: number; remaining: number; status: string }>(
      `SELECT amount::float8 AS amount, remaining::float8 AS remaining, status
         FROM customer_credits WHERE company_id = $1 AND invoice_id = $2`,
      [t.company.id, invoiceId]
    );
    expect(credits).toEqual([{ amount: 0.01, remaining: 0.01, status: "open" }]);
  });

  it("USD 86.02 has no residual and posts no FX line", async () => {
    const t = await h.createTenant({ name: "T479NoResidual" });
    const invoiceId = await sentInvoice(t);
    const r = await pay(t, invoiceId, 86.02);
    expect(r.status, r.text).toBe(201);
    const l = await legs(invoiceId);
    expect(l.bank).toBe(31591);
    expect(l.ar).toBe(31584);
    expect(l.credit2055).toBe(7);
    expect(l.fxLoss + l.fxGain).toBe(0);
    expect(l.codes).not.toContain("4090");
    expect(l.codes).not.toContain("5140");
    expect(l.debit).toBe(l.credit);
  });

  it("a residual with no FX loss account still refuses with REALISED_FX_ACCOUNT_MISSING", async () => {
    const t = await h.createTenant({ name: "T479NoAccount" });
    const invoiceId = await sentInvoice(t);
    await h.sql(`DELETE FROM accounts WHERE company_id = $1 AND code IN ('4090', '5140')`, [
      t.company.id,
    ]);
    const r = await pay(t, invoiceId, 86.01);
    expect(r.status, r.text).toBe(422);
    expect(r.body.code).toBe("REALISED_FX_ACCOUNT_MISSING");
  });

  it("settling a document whose A/R ledger residual is already 0 still loads the FX accounts", async () => {
    // Rate 0.5, invoice EUR 0.03: A/R = hu(3 x 0.5) = 2 fils. Two EUR 0.01 part payments each
    // round up to 1 fil, so the ledger residual is 0 while the document still owes EUR 0.01.
    // Paying EUR 0.02 (allowCredit) then has bank hu(2 x 0.5) = 1, A/R 1, credit 1 and an FX
    // loss of 1 fil, so the FX accounts are needed although the residual override is not set.
    const t = await h.createTenant({ name: "T479ZeroResidual" });
    const rate = 0.5;
    const rr = await t.as.post(`${base(t)}/exchange-rates`, {
      fromCurrency: "EUR",
      toCurrency: "AED",
      rate,
      effectiveDate: daysAgo(60),
    });
    expect(rr.status, rr.text).toBe(201);
    const inv = await t.as.post(`${base(t)}/invoices`, {
      customerName: "Globex",
      date: daysAgo(30),
      currency: "EUR",
      exchangeRate: rate,
      lines: [
        {
          description: "Work",
          quantity: 1,
          unitPrice: 0.03,
          vatRate: 0,
          vatSupplyType: "zero_rated",
        },
      ],
    });
    expect(inv.status, inv.text).toBe(200);
    const invoiceId = inv.body.id as string;
    expect((await t.as.patch(`/api/invoices/${invoiceId}/status`, { status: "sent" })).status).toBe(
      200
    );
    const bank = await accountByCode(t, "1020");
    const payAt = (amount: number) =>
      t.as.post(`${base(t)}/invoices/${invoiceId}/payments`, {
        date: daysAgo(1),
        amount,
        exchangeRate: rate,
        paymentAccountId: bank.id,
        allowCredit: true,
      });
    for (let i = 0; i < 2; i++) {
      const r = await payAt(0.01);
      expect(r.status, r.text).toBe(201);
    }
    // Ledger residual is 0 (2 fils invoiced, 1 + 1 cleared) before the final payment.
    expect(await netAr(t, invoiceId)).toBe(0);
    const r = await payAt(0.02);
    expect(r.status, r.text).toBe(201);
    const [last] = await h.sql<{ id: string }>(
      `SELECT id FROM journal_entries WHERE source = 'payment' AND source_id = $1
        ORDER BY created_at DESC LIMIT 1`,
      [invoiceId]
    );
    const lines = await h.sql<{ code: string; d: string; c: string }>(
      `SELECT a.code, SUM(ROUND(jl.debit * 100))::text AS d, SUM(ROUND(jl.credit * 100))::text AS c
         FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
        WHERE jl.entry_id = $1 GROUP BY a.code`,
      [last.id]
    );
    const get = (code: string, side: "d" | "c") =>
      Number(lines.find((x) => x.code === code)?.[side] ?? 0);
    expect(get("1020", "d")).toBe(1);
    expect(get("1040", "c")).toBe(1);
    expect(get("2055", "c")).toBe(1);
    expect(get("5140", "d")).toBe(1);
    expect(lines.reduce((s, x) => s + Number(x.d), 0)).toBe(
      lines.reduce((s, x) => s + Number(x.c), 0)
    );
    // Settlement ties (open 0, paid). Known existing behaviour, not fixed here: the two earlier
    // part payments each rounded A/R up, so GL 1040 ends one fil negative for this document.
    expect(await settled(invoiceId)).toEqual({ open: 0, status: "paid" });
    expect(await netAr(t, invoiceId)).toBe(-1);
  });
});
