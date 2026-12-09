/**
 * T-748: fixed assets and expense claims dated before tax_registration_date post no input VAT
 * (Dr 1050): the VAT stays in the asset cost / expense line. On or after the date they still do.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const BEFORE = "2026-02-10";
const AFTER = "2026-03-15";

const tenant = () =>
  h.createTenant({ name: "T748", companyColumns: { tax_registration_date: "2026-03-01" } });

async function lines(t: Tenant, source: string) {
  return h.sql<{ code: string; debit: string }>(
    `SELECT a.code, l.debit::text AS debit
       FROM journal_entries je
       JOIN journal_lines l ON l.entry_id = je.id
       JOIN accounts a ON a.id = l.account_id
      WHERE je.company_id = $1 AND je.source = $2`,
    [t.company.id, source]
  );
}

async function asset(t: Tenant, date: string) {
  const bank = await h.sql<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND code = '1020'`,
    [t.company.id]
  );
  const r = await t.as.post(`/api/companies/${t.company.id}/fixed-assets`, {
    assetName: "Laptop",
    category: "IT Equipment",
    purchaseDate: date,
    purchaseCost: 100000,
    usefulLifeYears: 3,
    paymentAccountId: bank[0].id,
    inputVat: 5000,
  });
  expect(r.status, r.text).toBeLessThan(300);
  return r.body.id as string;
}

async function unpaidAsset(t: Tenant, date: string) {
  const r = await t.as.post(`/api/companies/${t.company.id}/fixed-assets`, {
    assetName: "Printer",
    category: "IT Equipment",
    purchaseDate: date,
    purchaseCost: 100000,
    usefulLifeYears: 3,
  });
  expect(r.status, r.text).toBeLessThan(300);
  const bank = await h.sql<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND code = '1020'`,
    [t.company.id]
  );
  const cap = await t.as.post(`/api/fixed-assets/${r.body.id}/capitalize`, {
    paymentAccountId: bank[0].id,
    inputVat: 5000,
  });
  expect(cap.status, cap.text).toBeLessThan(300);
  return r.body.id as string;
}

async function claim(t: Tenant, date: string) {
  const c = await t.as.post(`/api/companies/${t.company.id}/expense-claims`, {
    title: "Claim",
    items: [
      {
        expense_date: date,
        category: "Travel",
        description: "Taxi",
        amount: 100,
        vat_amount: 5,
        has_tax_invoice: true,
      },
    ],
  });
  expect(c.status, c.text).toBe(200);
  expect((await t.as.post(`/api/expense-claims/${c.body.id}/submit`, {})).status).toBe(200);
  const a = await t.as.post(`/api/expense-claims/${c.body.id}/approve`, {});
  expect(a.status, a.text).toBe(200);
}

describe("T-748 pre-registration assets and claims recover no input VAT", () => {
  it("asset acquired before the registration date: no 1050, VAT is in the asset cost", async () => {
    const t = await tenant();
    const id = await asset(t, BEFORE);
    const posted = await lines(t, "fixed_asset");
    expect(posted.length).toBeGreaterThan(0);
    expect(posted.some((l) => l.code === "1050")).toBe(false);
    const row = await h.sql<{ purchase_cost: string; acquisition_vat: string }>(
      `SELECT purchase_cost::text, acquisition_vat::text FROM fixed_assets WHERE id = $1`,
      [id]
    );
    expect(Number(row[0].purchase_cost)).toBe(105000);
    expect(Number(row[0].acquisition_vat)).toBe(0);
  });

  it("asset acquired after the registration date still posts 1050", async () => {
    const t = await tenant();
    await asset(t, AFTER);
    const posted = await lines(t, "fixed_asset");
    expect(Number(posted.find((l) => l.code === "1050")?.debit)).toBe(5000);
  });

  it("expense claim before the registration date: no 1050, VAT in the expense line", async () => {
    const t = await tenant();
    await claim(t, BEFORE);
    const posted = await lines(t, "expense_claim");
    expect(posted.length).toBeGreaterThan(0);
    expect(posted.some((l) => l.code === "1050")).toBe(false);
    const total = posted.reduce((s, l) => s + Number(l.debit), 0);
    expect(total).toBeCloseTo(105, 2);
  });

  it("expense claim after the registration date still posts 1050", async () => {
    const t = await tenant();
    await claim(t, AFTER);
    const posted = await lines(t, "expense_claim");
    expect(Number(posted.find((l) => l.code === "1050")?.debit)).toBeCloseTo(5, 2);
  });

  it("capitalising an unpaid asset dated before registration: VAT goes into cost, no 1050", async () => {
    const t = await tenant();
    const id = await unpaidAsset(t, BEFORE);
    const posted = await lines(t, "fixed_asset");
    expect(posted.length).toBeGreaterThan(0);
    expect(posted.some((l) => l.code === "1050")).toBe(false);
    const row = await h.sql<{ c: string; n: string; v: string }>(
      `SELECT purchase_cost::text AS c, net_book_value::text AS n, acquisition_vat::text AS v
         FROM fixed_assets WHERE id = $1`,
      [id]
    );
    expect(Number(row[0].c)).toBe(105000);
    expect(Number(row[0].n)).toBe(105000);
    expect(Number(row[0].v)).toBe(0);
  });

  it("capitalising an unpaid asset dated after registration still posts 1050", async () => {
    const t = await tenant();
    await unpaidAsset(t, AFTER);
    const posted = await lines(t, "fixed_asset");
    expect(Number(posted.find((l) => l.code === "1050")?.debit)).toBe(5000);
  });
});
