/**
 * T-353: expense-claim payment and fixed-asset disposal proceeds / acquisition payment refuse a
 * bank account whose currency is not the company base currency (a foreign claim may still use a
 * bank in the claim's own currency, which posts the tagged leg). A base-currency bank still works.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";
import { dubaiIso } from "../helpers/dates";

const h = useHarness();
const daysAgo = (n: number) => dubaiIso(new Date(Date.now() - n * 86_400_000));
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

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

async function approvedClaim(t: Tenant, currency?: string): Promise<string> {
  const c = await t.as.post(`${base(t)}/expense-claims`, {
    title: "Trip",
    items: [
      {
        expense_date: daysAgo(25),
        category: "Travel",
        description: "Hotel",
        amount: 100,
        vat_amount: 0,
        ...(currency ? { currency } : {}),
        has_tax_invoice: false,
      },
    ],
  });
  expect(c.status, c.text).toBe(200);
  expect((await t.as.post(`/api/expense-claims/${c.body.id}/submit`, {})).status).toBe(200);
  const a = await t.as.post(`/api/expense-claims/${c.body.id}/approve`, {});
  expect(a.status, a.text).toBe(200);
  return c.body.id;
}

async function count(t: Tenant, source: string): Promise<number> {
  const r = await h.sql<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM journal_entries WHERE company_id = $1 AND source = $2`,
    [t.company.id, source]
  );
  return Number(r[0].n);
}

async function rate(t: Tenant, from: string, value: number) {
  const r = await t.as.post(`${base(t)}/exchange-rates`, {
    fromCurrency: from,
    toCurrency: "AED",
    rate: value,
    effectiveDate: daysAgo(30),
  });
  expect(r.status, r.text).toBe(201);
}

describe("T-353 expense claim payment bank currency", () => {
  it("refuses an AED claim paid from a USD bank; the claim stays approved with no payment journal", async () => {
    const t = await h.createTenant({ name: "T353Claim" });
    const usd = await bank(t, "1025", "USD");
    const id = await approvedClaim(t);
    const r = await t.as.post(`/api/expense-claims/${id}/mark-paid`, { payment_account_id: usd });
    expect(r.status, r.text).toBe(422);
    expect(r.body.code ?? r.body.error?.code).toBe("PAYMENT_ACCOUNT_CURRENCY_MISMATCH");
    const row = await h.sql<{ status: string }>(`SELECT status FROM expense_claims WHERE id = $1`, [
      id,
    ]);
    expect(row[0].status).toBe("approved");
    expect(await count(t, "expense_claim_payment")).toBe(0);
  });

  it("refuses a EUR claim paid from a USD bank", async () => {
    const t = await h.createTenant({ name: "T353Eur" });
    const usd = await bank(t, "1025", "USD");
    await rate(t, "EUR", 4);
    const id = await approvedClaim(t, "EUR");
    const r = await t.as.post(`/api/expense-claims/${id}/mark-paid`, { payment_account_id: usd });
    expect(r.status, r.text).toBe(422);
    expect(await count(t, "expense_claim_payment")).toBe(0);
  });

  it("pays an AED claim from an AED bank", async () => {
    const t = await h.createTenant({ name: "T353Aed" });
    const aed = await bank(t, "1026", "AED");
    const id = await approvedClaim(t);
    const r = await t.as.post(`/api/expense-claims/${id}/mark-paid`, { payment_account_id: aed });
    expect(r.status, r.text).toBe(200);
    expect(await count(t, "expense_claim_payment")).toBe(1);
  });

  it("still pays a USD claim from a USD bank with the tagged leg", async () => {
    const t = await h.createTenant({ name: "T353Usd" });
    const usd = await bank(t, "1025", "USD");
    await rate(t, "USD", 3.65);
    const id = await approvedClaim(t, "USD");
    const r = await t.as.post(`/api/expense-claims/${id}/mark-paid`, { payment_account_id: usd });
    expect(r.status, r.text).toBe(200);
    expect(await count(t, "expense_claim_payment")).toBe(1);
    const leg = await h.sql<{ foreign_currency: string | null; foreign_credit: string }>(
      `SELECT jl.foreign_currency, jl.foreign_credit::text AS foreign_credit
         FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
        WHERE je.company_id = $1 AND je.source = 'expense_claim_payment' AND jl.account_id = $2`,
      [t.company.id, usd]
    );
    expect(leg).toHaveLength(1);
    expect(leg[0].foreign_currency).toBe("USD");
    expect(Number(leg[0].foreign_credit)).toBe(100);
  });
});

describe("T-353 fixed asset bank currency", () => {
  async function asset(t: Tenant, paymentAccountId: string) {
    return t.as.post(`${base(t)}/fixed-assets`, {
      assetName: "Desk set",
      category: "furniture",
      purchaseDate: "2026-11-01",
      purchaseCost: 10000,
      usefulLifeYears: 5,
      depreciationMethod: "straight_line",
      paymentAccountId,
    });
  }

  it("refuses to acquire an asset paid from a USD bank", async () => {
    const t = await h.createTenant({ name: "T353Acq" });
    const usd = await bank(t, "1025", "USD");
    const a = await asset(t, usd);
    expect(a.status, a.text).toBe(422);
    expect(a.body.code ?? a.body.error?.code).toBe("PAYMENT_ACCOUNT_CURRENCY_MISMATCH");
    const rows = await h.sql<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM fixed_assets WHERE company_id = $1`,
      [t.company.id]
    );
    expect(Number(rows[0].n)).toBe(0);
  });

  it("refuses disposal proceeds to a USD bank; the asset stays and no disposal journal posts", async () => {
    const t = await h.createTenant({ name: "T353Disp" });
    const cash = await accountByCode(t, "1020");
    const usd = await bank(t, "1025", "USD");
    const a = await asset(t, cash.id);
    expect(a.status, a.text).toBe(201);
    const d = await t.as.post(`/api/fixed-assets/${a.body.id}/dispose`, {
      disposalDate: "2026-11-10",
      disposalAmount: 4000,
      proceedsAccountId: usd,
      vatTreatment: "out_of_scope",
    });
    expect(d.status, d.text).toBe(422);
    expect(d.body.code ?? d.body.error?.code).toBe("PAYMENT_ACCOUNT_CURRENCY_MISMATCH");
    const row = await h.sql<{ status: string }>(`SELECT status FROM fixed_assets WHERE id = $1`, [
      a.body.id,
    ]);
    expect(row[0].status).not.toBe("disposed");
    const je = await h.sql<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM journal_entries
        WHERE company_id = $1 AND source = 'fixed_asset' AND source_id = $2
          AND idempotency_key LIKE '%:dispose'`,
      [t.company.id, a.body.id]
    );
    expect(Number(je[0].n)).toBe(0);
  });

  it("accepts disposal proceeds to an AED bank", async () => {
    const t = await h.createTenant({ name: "T353DispOk" });
    const cash = await accountByCode(t, "1020");
    const aed = await bank(t, "1026", "AED");
    const a = await asset(t, cash.id);
    expect(a.status, a.text).toBe(201);
    const d = await t.as.post(`/api/fixed-assets/${a.body.id}/dispose`, {
      disposalDate: "2026-11-10",
      disposalAmount: 4000,
      proceedsAccountId: aed,
      vatTreatment: "out_of_scope",
    });
    expect(d.status, d.text).toBe(200);
  });
});
