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
});
