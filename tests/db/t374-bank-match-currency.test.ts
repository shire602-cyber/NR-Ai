/**
 * T-374: a bank line is matched to an invoice/bill only when the bank account currency is the base
 * currency or the document's own currency (cashLegFor contract). A third currency is refused with
 * 409 BANK_MATCH_CURRENCY_MISMATCH before anything is posted. T-387: a USD inflow with a bank fee
 * (fee in the bank currency) posts bank debit, fee debit and contra credit at the same rate.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";
import { dubaiIso } from "../helpers/dates";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const daysAgo = (n: number) => dubaiIso(new Date(Date.now() - n * 86_400_000));

async function setRate(t: Tenant, from: string, rate: number) {
  const r = await t.as.post(`${base(t)}/exchange-rates`, {
    fromCurrency: from,
    toCurrency: "AED",
    rate,
    effectiveDate: daysAgo(60),
  });
  expect(r.status, r.text).toBe(201);
}

async function bankLine(t: Tenant, currency: string, amount: string, inflow = true) {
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

async function sentInvoice(t: Tenant, currency: string, rate: number, unitPrice: number) {
  const inv = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Globex",
    date: daysAgo(30),
    currency,
    exchangeRate: rate,
    lines: [{ description: "Work", quantity: 1, unitPrice, vatRate: 5 }],
  });
  expect(inv.status, inv.text).toBe(200);
  const s = await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" });
  expect(s.status, s.text).toBe(200);
  return inv.body.id as string;
}

async function counts(companyId: string, lineId: string) {
  const [je] = await h.sql<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM journal_entries WHERE company_id = $1`,
    [companyId]
  );
  const [tx] = await h.sql<{ is_reconciled: boolean }>(
    `SELECT is_reconciled FROM bank_transactions WHERE id = $1`,
    [lineId]
  );
  return { journals: Number(je.n), reconciled: tx.is_reconciled };
}

describe("T-374 bank match currency guard", () => {
  it("refuses a EUR bank line against a USD invoice with 409 and posts nothing", async () => {
    const t = await h.createTenant({ name: "MatchEurUsd" });
    await setRate(t, "USD", 3.6725);
    await setRate(t, "EUR", 4.0);
    const invoiceId = await sentInvoice(t, "USD", 3.6725, 1000);
    const { line } = await bankLine(t, "EUR", "900.00");
    const before = await counts(t.company.id, line.id);
    const r = await t.as.post(`${base(t)}/bank-statements/${line.id}/match`, {
      matchedType: "invoice",
      matchedId: invoiceId,
    });
    expect(r.status, r.text).toBe(409);
    expect(r.body.code).toBe("BANK_MATCH_CURRENCY_MISMATCH");
    expect(await counts(t.company.id, line.id)).toEqual(before);
    expect(before.reconciled).toBe(false);
  });

  it("allows a USD bank line against a USD invoice", async () => {
    const t = await h.createTenant({ name: "MatchUsdUsd" });
    await setRate(t, "USD", 3.6725);
    const invoiceId = await sentInvoice(t, "USD", 3.6725, 1000);
    const { line, glAccountId } = await bankLine(t, "USD", "1050.00");
    const r = await t.as.post(`${base(t)}/bank-statements/${line.id}/match`, {
      matchedType: "invoice",
      matchedId: invoiceId,
    });
    expect(r.status, r.text).toBe(201);
    const [row] = await h.sql<{ debit: string }>(
      `SELECT ROUND(SUM(jl.debit) * 100)::text AS debit FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
        WHERE je.company_id = $1 AND jl.account_id = $2`,
      [t.company.id, glAccountId]
    );
    expect(row.debit).toBe("385613");
  });

  it("allows an AED bank line against a USD invoice under the cashLegFor contract", async () => {
    const t = await h.createTenant({ name: "MatchAedUsd" });
    await setRate(t, "USD", 3.6725);
    const invoiceId = await sentInvoice(t, "USD", 3.6725, 1000);
    const { line, glAccountId } = await bankLine(t, "AED", "3856.13");
    const r = await t.as.post(`${base(t)}/bank-statements/${line.id}/match`, {
      matchedType: "invoice",
      matchedId: invoiceId,
      amount: 1050, // USD 1,050.00 of the invoice, settled from the AED line
      exchangeRate: 3.6725,
    });
    expect(r.status, r.text).toBe(201);
    // A base-currency bank takes the untagged base amount (no foreign tag on the cash line).
    const rows = await h.sql<{ debit: string; foreign_currency: string | null }>(
      `SELECT ROUND(jl.debit * 100)::text AS debit, jl.foreign_currency FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
        WHERE je.company_id = $1 AND jl.account_id = $2 AND jl.debit > 0`,
      [t.company.id, glAccountId]
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].foreign_currency).toBeNull();
    expect(rows[0].debit).toBe("385613");
  });
});

describe("T-387 USD inflow with bank fee", () => {
  it("posts bank debit, fee debit and contra credit at the bank-leg rate", async () => {
    const t = await h.createTenant({ name: "FeeUsdIn" });
    await setRate(t, "USD", 3.6725);
    const { line, glAccountId } = await bankLine(t, "USD", "1000.00", true);
    const income = await accountByCode(t, "4010");
    const fee = await accountByCode(t, "5110");
    const r = await t.as.post(`${base(t)}/bank-statements/${line.id}/create-entry`, {
      accountId: income.id,
      bankFee: "10.00",
    });
    expect(r.status, r.text).toBe(201);
    const rows = await h.sql<{ account_id: string; debit: string; credit: string }>(
      `SELECT jl.account_id, ROUND(jl.debit * 100)::text AS debit, ROUND(jl.credit * 100)::text AS credit
         FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
        WHERE je.company_id = $1 AND je.status = 'posted'`,
      [t.company.id]
    );
    const sum = (id: string, col: "debit" | "credit") =>
      rows.filter((x) => x.account_id === id).reduce((a, x) => a + Number(x[col]), 0);
    expect(sum(glAccountId, "debit")).toBe(367250);
    expect(sum(fee.id, "debit")).toBe(3673);
    expect(sum(income.id, "credit")).toBe(370923);
  });
});
