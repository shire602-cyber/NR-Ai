/**
 * T-483: the A/R (1040) credit of a foreign-invoice payment is capped at the invoice's remaining
 * ledger A/R, so rounded-up part payments cannot leave 1040 one fil negative. When the cap is 0
 * the A/R leg stays as a foreign-only line (zero base, foreign credit), so the 1040 currency
 * balance (currency trial balance) clears too.
 *
 * Rate 0.5, EUR 0.03 invoice: A/R = hu(3 x 0.5) = 2 fils. Each EUR 0.01 part payment converts to
 * hu(0.5) = 1 fil, so after two of them the ledger residual is 0 while the document still owes
 * EUR 0.01.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";
import { receivableOpenSql } from "../../server/reporting/settlement";
import { dubaiIso } from "../helpers/dates";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const daysAgo = (n: number) => dubaiIso(new Date(Date.now() - n * 86_400_000));
const RATE = 0.5;

async function sentInvoice(t: Tenant, unitPrice: number, currency = "EUR") {
  if (currency !== "AED") {
    const rr = await t.as.post(`${base(t)}/exchange-rates`, {
      fromCurrency: currency,
      toCurrency: "AED",
      rate: RATE,
      effectiveDate: daysAgo(60),
    });
    expect(rr.status, rr.text).toBe(201);
  }
  const inv = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Globex",
    date: daysAgo(30),
    currency,
    ...(currency !== "AED" ? { exchangeRate: RATE } : {}),
    lines: [
      { description: "Work", quantity: 1, unitPrice, vatRate: 0, vatSupplyType: "zero_rated" },
    ],
  });
  expect(inv.status, inv.text).toBe(200);
  const s = await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" });
  expect(s.status, s.text).toBe(200);
  return inv.body.id as string;
}

async function payer(t: Tenant, invoiceId: string, currency = "EUR") {
  const bank = await accountByCode(t, "1020");
  return async (amount: number) => {
    const r = await t.as.post(`${base(t)}/invoices/${invoiceId}/payments`, {
      date: daysAgo(1),
      amount,
      ...(currency !== "AED" ? { exchangeRate: RATE } : {}),
      paymentAccountId: bank.id,
      allowCredit: true,
    });
    expect(r.status, r.text).toBe(201);
    return r;
  };
}

/** 1040 for the invoice (its entries and their reversals): base fils and foreign cents. */
async function net1040(t: Tenant, invoiceId: string) {
  const [r] = await h.sql<{ base: string; foreign: string }>(
    `WITH docs AS (
       SELECT id FROM journal_entries
        WHERE company_id = $2 AND source IN ('invoice', 'payment') AND source_id = $1)
     SELECT COALESCE(SUM(ROUND(jl.debit * 100) - ROUND(jl.credit * 100)), 0)::text AS base,
            COALESCE(SUM(ROUND(COALESCE(jl.foreign_debit, 0) * 100)
                       - ROUND(COALESCE(jl.foreign_credit, 0) * 100)), 0)::text AS foreign
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE a.code = '1040' AND je.status = 'posted' AND je.company_id = $2
        AND (je.id IN (SELECT id FROM docs) OR je.reversed_entry_id IN (SELECT id FROM docs))`,
    [invoiceId, t.company.id]
  );
  return { base: Number(r.base), foreign: Number(r.foreign) };
}

interface Leg {
  code: string;
  d: number;
  c: number;
  fd: number;
  fc: number;
}
/** Lines of the invoice's n-th payment entry (0-based, creation order). */
async function paymentEntry(invoiceId: string, n: number) {
  const entries = await h.sql<{ id: string }>(
    `SELECT id FROM journal_entries WHERE source = 'payment' AND source_id = $1 AND status = 'posted'
      ORDER BY created_at, id`,
    [invoiceId]
  );
  const rows = await h.sql<{ code: string; d: string; c: string; fd: string; fc: string }>(
    `SELECT a.code, ROUND(jl.debit * 100)::text AS d, ROUND(jl.credit * 100)::text AS c,
            ROUND(COALESCE(jl.foreign_debit, 0) * 100)::text AS fd,
            ROUND(COALESCE(jl.foreign_credit, 0) * 100)::text AS fc
       FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
      WHERE jl.entry_id = $1 ORDER BY a.code`,
    [entries[n].id]
  );
  const legs: Leg[] = rows.map((r) => ({
    code: r.code,
    d: Number(r.d),
    c: Number(r.c),
    fd: Number(r.fd),
    fc: Number(r.fc),
  }));
  const sum = (k: "d" | "c") => legs.reduce((s, l) => s + l[k], 0);
  return { legs, balanced: sum("d") === sum("c"), count: entries.length };
}

async function settled(invoiceId: string) {
  const [row] = await h.sql<{ open: string; status: string }>(
    `SELECT ${receivableOpenSql("i")}::text AS open, i.status FROM invoices i WHERE i.id = $1`,
    [invoiceId]
  );
  return { open: Number(row.open), status: row.status };
}

describe("T-483 A/R credit is capped at the ledger residual", () => {
  it("EUR 0.03 at 0.5, payments 0.01 + 0.01 + 0.02: 1040 nets 0 in base and EUR, entries balance, settlement ties", async () => {
    const t = await h.createTenant({ name: "T483Residual" });
    const invoiceId = await sentInvoice(t, 0.03);
    const payAt = await payer(t, invoiceId);
    expect(await net1040(t, invoiceId)).toEqual({ base: 2, foreign: 3 });
    await payAt(0.01);
    await payAt(0.01);
    expect(await net1040(t, invoiceId)).toEqual({ base: 0, foreign: 1 });
    await payAt(0.02);

    // 1040 for this invoice nets to exactly 0, never negative, in base AND in its own currency.
    expect(await net1040(t, invoiceId)).toEqual({ base: 0, foreign: 0 });

    const last = await paymentEntry(invoiceId, 2);
    expect(last.count).toBe(3);
    expect(last.balanced).toBe(true);
    // Bank 1, customer credit 1, A/R foreign-only (base 0, EUR 0.01), no FX line.
    expect(last.legs).toEqual([
      { code: "1020", d: 1, c: 0, fd: 0, fc: 0 },
      { code: "1040", d: 0, c: 0, fd: 0, fc: 1 },
      { code: "2055", d: 0, c: 1, fd: 0, fc: 1 },
    ]);
    for (const n of [0, 1]) expect((await paymentEntry(invoiceId, n)).balanced).toBe(true);

    // Settlement open balance equals the 1040 residual (both 0), invoice is paid.
    const s = await settled(invoiceId);
    expect(s).toEqual({ open: 0, status: "paid" });
    expect(Math.round(s.open * 100)).toBe((await net1040(t, invoiceId)).base);
  });

  it("(a) final EUR 0.01 with no overpayment: Dr bank / Cr FX gain plus a foreign-only A/R line", async () => {
    const t = await h.createTenant({ name: "T483NoOverpay" });
    const invoiceId = await sentInvoice(t, 0.03);
    const payAt = await payer(t, invoiceId);
    await payAt(0.01);
    await payAt(0.01);
    await payAt(0.01);
    const last = await paymentEntry(invoiceId, 2);
    expect(last.balanced).toBe(true);
    expect(last.legs).toEqual([
      { code: "1020", d: 1, c: 0, fd: 0, fc: 0 },
      { code: "1040", d: 0, c: 0, fd: 0, fc: 1 },
      { code: "4090", d: 0, c: 1, fd: 0, fc: 0 },
    ]);
    expect(await net1040(t, invoiceId)).toEqual({ base: 0, foreign: 0 });
    expect(await settled(invoiceId)).toEqual({ open: 0, status: "paid" });
  });

  it("(b) the cap binds at a positive amount: A/R 1 fil of 2, the other fil is FX gain", async () => {
    // EUR 0.05 at 0.5: A/R = hu(2.5) = 3 fils; two EUR 0.01 payments clear 1 + 1, residual 1.
    // The final EUR 0.03 would credit hu(1.5) = 2: capped to 1, fil 2 is FX gain.
    const t = await h.createTenant({ name: "T483PositiveCap" });
    const invoiceId = await sentInvoice(t, 0.05);
    const payAt = await payer(t, invoiceId);
    await payAt(0.01);
    await payAt(0.01);
    expect(await net1040(t, invoiceId)).toEqual({ base: 1, foreign: 3 });
    await payAt(0.03);
    const last = await paymentEntry(invoiceId, 2);
    expect(last.balanced).toBe(true);
    expect(last.legs).toEqual([
      { code: "1020", d: 2, c: 0, fd: 0, fc: 0 },
      { code: "1040", d: 0, c: 1, fd: 0, fc: 3 },
      { code: "4090", d: 0, c: 1, fd: 0, fc: 0 },
    ]);
    expect(await net1040(t, invoiceId)).toEqual({ base: 0, foreign: 0 });
    expect(await settled(invoiceId)).toEqual({ open: 0, status: "paid" });
  });

  it("(c) reversing a capped payment mirrors the foreign-only line; paying again re-clears 1040", async () => {
    const t = await h.createTenant({ name: "T483Reverse" });
    const invoiceId = await sentInvoice(t, 0.03);
    const payAt = await payer(t, invoiceId);
    await payAt(0.01);
    await payAt(0.01);
    const third = await payAt(0.01);
    expect(await net1040(t, invoiceId)).toEqual({ base: 0, foreign: 0 });

    const { reverseInvoicePayment } = await import("../../server/services/invoice-payment.service");
    const rev = await reverseInvoicePayment({
      companyId: t.company.id,
      paymentId: third.body.payment.id,
      actorId: t.user.id,
      reason: "Wrong account",
    });
    expect(rev.reversed).toBe(true);
    // The reversal restores the EUR 0.01 owed on 1040 with no base movement.
    expect(await net1040(t, invoiceId)).toEqual({ base: 0, foreign: 1 });
    const unbalanced = await h.sql<{ id: string }>(
      `SELECT je.id FROM journal_entries je JOIN journal_lines jl ON jl.entry_id = je.id
        WHERE je.company_id = $1 AND je.status = 'posted'
        GROUP BY je.id HAVING SUM(jl.debit) <> SUM(jl.credit)`,
      [t.company.id]
    );
    expect(unbalanced).toEqual([]);
    expect((await settled(invoiceId)).status).not.toBe("paid");

    await payAt(0.01);
    expect(await net1040(t, invoiceId)).toEqual({ base: 0, foreign: 0 });
    expect(await settled(invoiceId)).toEqual({ open: 0, status: "paid" });
  });

  it("(d) an AED invoice payment posts exactly the same two plain legs as before", async () => {
    const t = await h.createTenant({ name: "T483Aed" });
    const invoiceId = await sentInvoice(t, 10, "AED");
    const payAt = await payer(t, invoiceId, "AED");
    await payAt(4);
    await payAt(6);
    for (const [n, fils] of [
      [0, 400],
      [1, 600],
    ] as const) {
      const e = await paymentEntry(invoiceId, n);
      expect(e.legs).toEqual([
        { code: "1020", d: fils, c: 0, fd: 0, fc: 0 },
        { code: "1040", d: 0, c: fils, fd: 0, fc: 0 },
      ]);
    }
    expect(await net1040(t, invoiceId)).toEqual({ base: 0, foreign: 0 });
  });
});
