/**
 * T-373: the bank fee on a foreign-currency bank line is entered in the line (bank) currency and
 * converted with the same rate as the bank leg. Before the fix the raw fee was posted as base
 * fils and `gross = bankBase - fee` mixed the two currencies.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";
import { dubaiIso } from "../helpers/dates";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const daysAgo = (n: number) => dubaiIso(new Date(Date.now() - n * 86_400_000));

async function bankLine(t: Tenant, currency: string, csvRow: [string, string, string]) {
  const ba = await t.as.post(`${base(t)}/bank-accounts`, {
    nameEn: `${currency} current`,
    bankName: "FAB",
    currency,
  });
  expect(ba.status, ba.text).toBe(201);
  const [date, description, debit] = csvRow;
  const imp = await t.as.post(`${base(t)}/bank-statements/import`, {
    bankAccountId: ba.body.id,
    csvContent: `Date,Description,Debit,Credit\n${date},${description},${debit},`,
    acknowledgeAmbiguity: true,
  });
  expect(imp.status, imp.text).toBe(201);
  const list = await t.as.get(
    `${base(t)}/bank-statements/transactions?bankAccountId=${ba.body.id}`
  );
  const line = (list.body as Array<{ id: string; description: string }>).find(
    (l) => l.description === description
  );
  if (!line) throw new Error("line not imported");
  return { line, glAccountId: ba.body.glAccountId as string };
}

async function postedLines(companyId: string) {
  return h.sql<{ account_id: string; debit: string; credit: string }>(
    `SELECT jl.account_id, ROUND(jl.debit * 100)::text AS debit, ROUND(jl.credit * 100)::text AS credit
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
      WHERE je.company_id = $1 AND je.status = 'posted'`,
    [companyId]
  );
}

describe("T-373 bank fee on foreign-currency create-entry", () => {
  it("converts the fee at the bank-leg rate (USD 1,000 out, fee 10)", async () => {
    const t = await h.createTenant({ name: "FeeFx" });
    const rate = await t.as.post(`${base(t)}/exchange-rates`, {
      fromCurrency: "USD",
      toCurrency: "AED",
      rate: 3.6725,
      effectiveDate: daysAgo(40),
    });
    expect(rate.status, rate.text).toBe(201);
    const { line, glAccountId } = await bankLine(t, "USD", [daysAgo(2), "SUPPLIER USD", "1000.00"]);
    const expense = await accountByCode(t, "5000");
    const fee = await accountByCode(t, "5110");
    const r = await t.as.post(`${base(t)}/bank-statements/${line.id}/create-entry`, {
      accountId: expense.id,
      bankFee: "10.00",
    });
    expect(r.status, r.text).toBe(201);
    const rows = await postedLines(t.company.id);
    const sum = (id: string, col: "debit" | "credit") =>
      rows.filter((x) => x.account_id === id).reduce((a, x) => a + Number(x[col]), 0);
    expect(sum(glAccountId, "credit")).toBe(367250); // 1,000.00 USD x 3.6725
    expect(sum(fee.id, "debit")).toBe(3673); // 10.00 USD x 3.6725 = 36.725 -> 36.73
    expect(sum(expense.id, "debit")).toBe(363577); // 3,635.77
    const d = rows.reduce((a, x) => a + Number(x.debit), 0);
    const c = rows.reduce((a, x) => a + Number(x.credit), 0);
    expect(d).toBe(c);
  });

  it("rejects a foreign fee >= the line amount with 422 and posts nothing", async () => {
    const t = await h.createTenant({ name: "FeeFxBig" });
    const rate = await t.as.post(`${base(t)}/exchange-rates`, {
      fromCurrency: "USD",
      toCurrency: "AED",
      rate: 3.6725,
      effectiveDate: daysAgo(40),
    });
    expect(rate.status, rate.text).toBe(201);
    const { line } = await bankLine(t, "USD", [daysAgo(2), "SMALL USD", "10.00"]);
    const expense = await accountByCode(t, "5000");
    const r = await t.as.post(`${base(t)}/bank-statements/${line.id}/create-entry`, {
      accountId: expense.id,
      bankFee: "10.00",
    });
    expect(r.status, r.text).toBe(422);
    expect(r.body.code).toBe("BANK_FEE_TOO_LARGE");
    expect(await postedLines(t.company.id)).toHaveLength(0);
  });

  it("leaves the AED path unchanged (fee in AED fils)", async () => {
    const t = await h.createTenant({ name: "FeeAed" });
    const { line, glAccountId } = await bankLine(t, "AED", [daysAgo(2), "SUPPLIER AED", "1000.00"]);
    const expense = await accountByCode(t, "5000");
    const fee = await accountByCode(t, "5110");
    const r = await t.as.post(`${base(t)}/bank-statements/${line.id}/create-entry`, {
      accountId: expense.id,
      bankFee: "10.00",
    });
    expect(r.status, r.text).toBe(201);
    const rows = await postedLines(t.company.id);
    const sum = (id: string, col: "debit" | "credit") =>
      rows.filter((x) => x.account_id === id).reduce((a, x) => a + Number(x[col]), 0);
    expect(sum(glAccountId, "credit")).toBe(100000);
    expect(sum(fee.id, "debit")).toBe(1000);
    expect(sum(expense.id, "debit")).toBe(99000);
  });
});
