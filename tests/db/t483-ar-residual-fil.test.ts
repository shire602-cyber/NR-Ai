/**
 * T-483: the A/R (1040) credit of a foreign-invoice payment is capped at the invoice's remaining
 * ledger A/R, so rounded-up part payments cannot leave 1040 one fil negative.
 *
 * Rate 0.5, EUR 0.03 invoice: A/R = hu(3 x 0.5) = 2 fils. Each EUR 0.01 part payment converts to
 * hu(0.5) = 1 fil, so after two of them the ledger residual is 0 while the document still owes
 * EUR 0.01. The final EUR 0.02 payment (allowCredit) would credit A/R another fil: it must credit 0.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";
import { receivableOpenSql } from "../../server/reporting/settlement";
import { dubaiIso } from "../helpers/dates";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const daysAgo = (n: number) => dubaiIso(new Date(Date.now() - n * 86_400_000));
const RATE = 0.5;

async function sentInvoice(t: Tenant) {
  const rr = await t.as.post(`${base(t)}/exchange-rates`, {
    fromCurrency: "EUR",
    toCurrency: "AED",
    rate: RATE,
    effectiveDate: daysAgo(60),
  });
  expect(rr.status, rr.text).toBe(201);
  const inv = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Globex",
    date: daysAgo(30),
    currency: "EUR",
    exchangeRate: RATE,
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
  const s = await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" });
  expect(s.status, s.text).toBe(200);
  return inv.body.id as string;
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

describe("T-483 A/R credit is capped at the ledger residual", () => {
  it("EUR 0.03 at 0.5, payments 0.01 + 0.01 + 0.02: 1040 nets to 0, entries balance, settlement ties", async () => {
    const t = await h.createTenant({ name: "T483Residual" });
    const invoiceId = await sentInvoice(t);
    const bank = await accountByCode(t, "1020");
    const payAt = (amount: number) =>
      t.as.post(`${base(t)}/invoices/${invoiceId}/payments`, {
        date: daysAgo(1),
        amount,
        exchangeRate: RATE,
        paymentAccountId: bank.id,
        allowCredit: true,
      });
    expect(await netAr(t, invoiceId)).toBe(2);
    for (const amount of [0.01, 0.01]) {
      const r = await payAt(amount);
      expect(r.status, r.text).toBe(201);
    }
    expect(await netAr(t, invoiceId)).toBe(0);
    const last = await payAt(0.02);
    expect(last.status, last.text).toBe(201);

    // 1040 for this invoice nets to exactly 0, never negative.
    expect(await netAr(t, invoiceId)).toBe(0);

    // Every payment entry balances; the final one clears no more A/R than was left.
    const entries = await h.sql<{ id: string; d: string; c: string; ar: string }>(
      `SELECT je.id,
              SUM(ROUND(jl.debit * 100))::text AS d,
              SUM(ROUND(jl.credit * 100))::text AS c,
              COALESCE(SUM(CASE WHEN a.code = '1040' THEN ROUND(jl.credit * 100) END), 0)::text AS ar
         FROM journal_entries je
         JOIN journal_lines jl ON jl.entry_id = je.id
         JOIN accounts a ON a.id = jl.account_id
        WHERE je.source = 'payment' AND je.source_id = $1 AND je.status = 'posted'
        GROUP BY je.id, je.created_at ORDER BY je.created_at`,
      [invoiceId]
    );
    expect(entries).toHaveLength(3);
    for (const e of entries) expect(e.d).toBe(e.c);
    expect(entries.map((e) => Number(e.ar))).toEqual([1, 1, 0]);

    // Settlement open balance equals the 1040 residual (both 0), invoice is paid.
    const [row] = await h.sql<{ open: string; status: string }>(
      `SELECT ${receivableOpenSql("i")}::text AS open, i.status FROM invoices i WHERE i.id = $1`,
      [invoiceId]
    );
    expect({ open: Number(row.open), status: row.status }).toEqual({ open: 0, status: "paid" });
    expect(Math.round(Number(row.open) * 100)).toBe(await netAr(t, invoiceId));
  });
});
