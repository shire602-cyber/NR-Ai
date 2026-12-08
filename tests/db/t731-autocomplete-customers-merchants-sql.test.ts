/**
 * T-731: GET /api/autocomplete/customers and /merchants aggregate in SQL (scoped to the company,
 * escaped LIKE, GROUP BY, LIMIT), as /descriptions does since T-660, instead of loading the whole
 * invoice / receipt history per keystroke.
 */
import { expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

type T = Awaited<ReturnType<typeof h.createTenant>>;

async function seedInvoice(
  t: T,
  customerName: string,
  customerTrn: string | null,
  date = "2026-01-01"
) {
  await h.sql(
    `INSERT INTO invoices (company_id, number, customer_name, customer_trn, date, invoice_type, source)
     VALUES ($1, $2, $3, $4, $5, 'invoice', 'app')`,
    [
      t.company.id,
      `T731-${Math.random().toString(36).slice(2, 10)}`,
      customerName,
      customerTrn,
      date,
    ]
  );
}

async function seedReceipt(
  t: T,
  merchant: string | null,
  category: string | null,
  amount: number,
  vat: number,
  createdAt: string
) {
  await h.sql(
    `INSERT INTO receipts (company_id, uploaded_by, merchant, category, amount, vat_amount, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [t.company.id, t.user.id, merchant, category, amount, vat, createdAt]
  );
}

const get = (t: T, path: string, params: Record<string, string | number>) => {
  const qs = new URLSearchParams({ companyId: t.company.id, ...params } as Record<string, string>);
  return t.as.get(`/api/autocomplete/${path}?${qs.toString()}`);
};

it("T-731: customers group case-insensitively, rank by frequency, match name or TRN", async () => {
  const t = await h.createTenant();
  await seedInvoice(t, "acme gulf", null, "2026-01-01");
  await seedInvoice(t, "Acme Gulf", "100111111100003", "2026-03-01");
  await seedInvoice(t, "ACME GULF", "100111111100003", "2026-02-01");
  await seedInvoice(t, "Beta Trading", "100222222200003");

  const all = await get(t, "customers", {});
  expect(all.status, all.text).toBe(200);
  expect(all.body).toEqual([
    { name: "Acme Gulf", trn: "100111111100003", invoiceCount: 3 },
    { name: "Beta Trading", trn: "100222222200003", invoiceCount: 1 },
  ]);

  expect((await get(t, "customers", { query: "BETA" })).body).toEqual([
    { name: "Beta Trading", trn: "100222222200003", invoiceCount: 1 },
  ]);
  // Matches on the TRN too.
  expect((await get(t, "customers", { query: "2222222" })).body).toHaveLength(1);
});

it("T-731: customers treat % and _ literally, respect limit, and stay inside the company", async () => {
  const a = await h.createTenant();
  const b = await h.createTenant();
  await seedInvoice(a, "50% Off Co", null);
  await seedInvoice(a, "500 Off Co", null);
  await seedInvoice(a, "a_b Ltd", null);
  await seedInvoice(a, "axb Ltd", null);
  await seedInvoice(b, "Other Tenant LLC", null);

  expect(
    (await get(a, "customers", { query: "%" })).body.map((c: { name: string }) => c.name)
  ).toEqual(["50% Off Co"]);
  expect(
    (await get(a, "customers", { query: "_" })).body.map((c: { name: string }) => c.name)
  ).toEqual(["a_b Ltd"]);
  expect((await get(a, "customers", { limit: 2 })).body).toHaveLength(2);
  expect((await get(a, "customers", { query: "other" })).body).toEqual([]);
  expect((await get(b, "customers", {})).body.map((c: { name: string }) => c.name)).toEqual([
    "Other Tenant LLC",
  ]);
});

it("T-731: merchants group, rank, take category and last amount from the newest receipt", async () => {
  const t = await h.createTenant();
  await seedReceipt(t, "Carrefour", "Groceries", 100, 5, "2026-01-01T00:00:00Z");
  await seedReceipt(t, "CARREFOUR", "Office Supplies", 200, 10, "2026-02-01T00:00:00Z");
  await seedReceipt(t, "Spinneys", "Groceries", 50, 2.5, "2026-01-05T00:00:00Z");
  await seedReceipt(t, null, "Other", 1, 0, "2026-01-06T00:00:00Z");
  await seedReceipt(t, "", "Other", 1, 0, "2026-01-07T00:00:00Z");

  const all = await get(t, "merchants", {});
  expect(all.status, all.text).toBe(200);
  expect(all.body).toEqual([
    { name: "CARREFOUR", category: "Office Supplies", receiptCount: 2, lastAmount: 210 },
    { name: "Spinneys", category: "Groceries", receiptCount: 1, lastAmount: 52.5 },
  ]);
  expect((await get(t, "merchants", { query: "spin" })).body).toHaveLength(1);
  expect((await get(t, "merchants", { limit: 1 })).body).toHaveLength(1);
});

it("T-731: merchants treat % literally and never cross companies", async () => {
  const a = await h.createTenant();
  const b = await h.createTenant();
  await seedReceipt(a, "100% Fresh", null, 1, 0, "2026-01-01T00:00:00Z");
  await seedReceipt(a, "1000 Fresh", null, 1, 0, "2026-01-01T00:00:00Z");
  await seedReceipt(b, "Fresh Elsewhere", null, 1, 0, "2026-01-01T00:00:00Z");

  expect(
    (await get(a, "merchants", { query: "%" })).body.map((m: { name: string }) => m.name)
  ).toEqual(["100% Fresh"]);
  expect((await get(a, "merchants", { query: "elsewhere" })).body).toEqual([]);
});

it("T-731: _ and a backslash are literal in the merchants query", async () => {
  const t = await h.createTenant();
  await seedReceipt(t, "a_b Shop", null, 1, 0, "2026-01-01T00:00:00Z");
  await seedReceipt(t, "axb Shop", null, 1, 0, "2026-01-01T00:00:00Z");
  await seedReceipt(t, "back\\slash Mart", null, 1, 0, "2026-01-01T00:00:00Z");

  const names = async (query: string) =>
    (await get(t, "merchants", { query })).body.map((m: { name: string }) => m.name);
  expect(await names("_")).toEqual(["a_b Shop"]);
  expect(await names("a_b")).toEqual(["a_b Shop"]);
  expect(await names("\\")).toEqual(["back\\slash Mart"]);
});

it("T-731: a backslash is literal in the customers query", async () => {
  const t = await h.createTenant();
  await seedInvoice(t, "back\\slash Ltd", null);
  await seedInvoice(t, "plain Ltd", null);

  const res = await get(t, "customers", { query: "\\" });
  expect(res.status, res.text).toBe(200);
  expect(res.body.map((c: { name: string }) => c.name)).toEqual(["back\\slash Ltd"]);
});
