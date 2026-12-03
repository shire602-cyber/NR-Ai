/**
 * T-392: a receipt refuses a payment account that is a bank account in a currency other than the
 * receipt's own (422 PAYMENT_ACCOUNT_CURRENCY_MISMATCH, no journal). Same-currency banks and
 * cash accounts keep posting; a revise of a receipt already posted against a mismatched bank is
 * refused until the account is changed.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";
import { dubaiIso } from "../helpers/dates";

const h = useHarness();
const daysAgo = (n: number) => dubaiIso(new Date(Date.now() - n * 86_400_000));

async function bank(t: Tenant, code: string, currency: string): Promise<string> {
  const gl = await h.sql<{ id: string }>(
    `INSERT INTO accounts (company_id, code, name_en, type, sub_type, is_active)
     VALUES ($1, $2, $3, 'asset', 'bank', true) RETURNING id`,
    [t.company.id, code, `${currency} Bank`]
  );
  await h.sql(
    `INSERT INTO bank_accounts (company_id, name_en, bank_name, currency, gl_account_id)
     VALUES ($1, $2, 'FAB', $3, $4)`,
    [t.company.id, `${currency} Current`, currency, gl[0].id]
  );
  return gl[0].id;
}

async function rate(t: Tenant, from: string, value: number) {
  const r = await t.as.post(`/api/companies/${t.company.id}/exchange-rates`, {
    fromCurrency: from,
    toCurrency: "AED",
    rate: value,
    effectiveDate: daysAgo(30),
  });
  expect(r.status, r.text).toBe(201);
}

async function draft(t: Tenant, currency?: string): Promise<string> {
  const r = await t.as.post(`/api/companies/${t.company.id}/receipts`, {
    merchant: "Vendor",
    date: daysAgo(3),
    amount: 100,
    vatAmount: 0,
    invoiceNumber: `T392-${Math.random().toString(36).slice(2, 8)}`,
    ...(currency ? { currency } : {}),
  });
  expect(r.status, r.text).toBe(200);
  return r.body.id;
}

async function bankLeg(glId: string) {
  const r = await h.sql<{
    foreign_currency: string | null;
    foreign_credit: string;
    credit: string;
  }>(
    `SELECT foreign_currency, foreign_credit::text AS foreign_credit, credit::text AS credit
       FROM journal_lines WHERE account_id = $1`,
    [glId]
  );
  expect(r).toHaveLength(1);
  return r[0];
}

async function journalCount(t: Tenant): Promise<number> {
  const r = await h.sql<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM journal_entries WHERE company_id = $1 AND source = 'receipt'`,
    [t.company.id]
  );
  return Number(r[0].n);
}

describe("T-392 receipt payment bank currency", () => {
  it("refuses a EUR receipt paid from a USD bank and posts no journal", async () => {
    const t = await h.createTenant({ name: "T392Eur" });
    const usd = await bank(t, "1092", "USD");
    const exp = await accountByCode(t, "5010");
    await rate(t, "EUR", 4);
    const id = await draft(t, "EUR");
    const r = await t.as.post(`/api/receipts/${id}/post`, {
      accountId: exp.id,
      paymentAccountId: usd,
    });
    expect(r.status, r.text).toBe(422);
    expect(r.body.code ?? r.body.error?.code).toBe("PAYMENT_ACCOUNT_CURRENCY_MISMATCH");
    expect(await journalCount(t)).toBe(0);
  });

  it("refuses an AED receipt paid from a USD bank and posts no journal", async () => {
    const t = await h.createTenant({ name: "T392Aed" });
    const usd = await bank(t, "1092", "USD");
    const exp = await accountByCode(t, "5010");
    const id = await draft(t);
    const r = await t.as.post(`/api/receipts/${id}/post`, {
      accountId: exp.id,
      paymentAccountId: usd,
    });
    expect(r.status, r.text).toBe(422);
    expect(r.body.code ?? r.body.error?.code).toBe("PAYMENT_ACCOUNT_CURRENCY_MISMATCH");
    expect(await journalCount(t)).toBe(0);
  });

  it("posts a USD receipt from a USD bank with the tagged leg", async () => {
    const t = await h.createTenant({ name: "T392Usd" });
    const usd = await bank(t, "1092", "USD");
    const exp = await accountByCode(t, "5010");
    await rate(t, "USD", 3.65);
    const id = await draft(t, "USD");
    const r = await t.as.post(`/api/receipts/${id}/post`, {
      accountId: exp.id,
      paymentAccountId: usd,
    });
    expect(r.status, r.text).toBe(200);
    expect(await journalCount(t)).toBe(1);
    const leg = await bankLeg(usd);
    expect(leg.foreign_currency).toBe("USD");
    expect(Number(leg.foreign_credit)).toBe(100);
    expect(Number(leg.credit)).toBe(365);
  });

  it("posts a USD receipt from an AED bank at the rate with no foreign tag", async () => {
    const t = await h.createTenant({ name: "T392UsdAed" });
    const aed = await bank(t, "1093", "AED");
    const exp = await accountByCode(t, "5010");
    await rate(t, "USD", 3.65);
    const id = await draft(t, "USD");
    const r = await t.as.post(`/api/receipts/${id}/post`, {
      accountId: exp.id,
      paymentAccountId: aed,
    });
    expect(r.status, r.text).toBe(200);
    const leg = await bankLeg(aed);
    expect(leg.foreign_currency).toBeNull();
    expect(Number(leg.credit)).toBe(365);
  });

  it("posts an AED receipt paid from a cash account", async () => {
    const t = await h.createTenant({ name: "T392Cash" });
    const exp = await accountByCode(t, "5010");
    const cash = await accountByCode(t, "1020");
    const id = await draft(t);
    const r = await t.as.post(`/api/receipts/${id}/post`, {
      accountId: exp.id,
      paymentAccountId: cash.id,
    });
    expect(r.status, r.text).toBe(200);
  });

  it("still posts an AED receipt from an AED bank", async () => {
    const t = await h.createTenant({ name: "T392AedAed" });
    const aed = await bank(t, "1093", "AED");
    const exp = await accountByCode(t, "5010");
    const id = await draft(t);
    const r = await t.as.post(`/api/receipts/${id}/post`, {
      accountId: exp.id,
      paymentAccountId: aed,
    });
    expect(r.status, r.text).toBe(200);
    expect(await journalCount(t)).toBe(1);
  });

  it("refuses a revise of a receipt already posted against a mismatched bank", async () => {
    const t = await h.createTenant({ name: "T392Revise" });
    const aed = await bank(t, "1093", "AED");
    const exp = await accountByCode(t, "5010");
    const id = await draft(t);
    const p = await t.as.post(`/api/receipts/${id}/post`, {
      accountId: exp.id,
      paymentAccountId: aed,
    });
    expect(p.status, p.text).toBe(200);
    // The account's bank currency changes after posting: legacy mismatch state.
    await h.sql(`UPDATE bank_accounts SET currency = 'USD' WHERE gl_account_id = $1`, [aed]);
    const before = await journalCount(t);
    const r = await t.as.post(`/api/receipts/${id}/revise`, { amount: 120 });
    expect(r.status, r.text).toBe(422);
    expect(r.body.code ?? r.body.error?.code).toBe("PAYMENT_ACCOUNT_CURRENCY_MISMATCH");
    expect(await journalCount(t)).toBe(before);
  });
});
