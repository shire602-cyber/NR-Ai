// T-121 - Sales by Product/Service must report net sales: stored line net (after line and
// document discounts), credit notes netted against the same product, and a total that ties to
// P&L revenue for the period.
import { expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const date = "2026-02-10";
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const range = "startDate=2026-02-01&endDate=2026-02-28";

async function issue(t: Tenant, lines: Record<string, unknown>[], other = {}): Promise<string> {
  const draft = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Acme",
    date,
    placeOfSupplyEmirate: "dubai",
    lines,
    ...other,
  });
  expect(draft.status, draft.text).toBe(200);
  const issued = await t.as.patch(`/api/invoices/${draft.body.id}/status`, { status: "sent" });
  expect(issued.status, issued.text).toBe(200);
  return draft.body.id;
}

const line = (description: string, quantity: number, unitPrice: number, extra = {}) => ({
  description,
  quantity,
  unitPrice,
  vatRate: 5,
  ...extra,
});

async function fixture() {
  const t = await h.createTenant();
  // A: Design 2 x 500 less a 100 line discount (net 900), Hosting 200.
  await issue(t, [
    line("Design", 2, 500, { discountType: "amount", discountValue: 100 }),
    line("Hosting", 1, 200),
  ]);
  // B: 10% document discount over Design 1000 + Training 500 (net 900 and 450).
  await issue(t, [line("Design", 1, 1000), line("Training", 1, 500)], {
    discountType: "percent",
    discountValue: 10,
  });
  // C: a partial credit of 300 against Design on invoice A.
  const [a] = await h.sql<{ id: string }>(
    `SELECT i.id FROM invoices i WHERE i.company_id = $1 ORDER BY i.created_at LIMIT 1`,
    [t.company.id]
  );
  const cn = await t.as.post(`${base(t)}/invoices/${a.id}/credit-note`, {
    date,
    lines: [line("Design", 1, 300)],
  });
  expect(cn.status, cn.text).toBe(201);
  return t;
}

it("T-121: rows carry net sales per product with credits netted, no [Credit] rows", async () => {
  const t = await fixture();
  const res = await t.as.get(`${base(t)}/reports/sales-product-service?${range}`);
  expect(res.status, res.text).toBe(200);
  const byName = Object.fromEntries(res.body.rows.map((r: any) => [r.productService, r]));
  expect(res.body.rows.map((r: any) => r.productService).sort()).toEqual([
    "Design",
    "Hosting",
    "Training",
  ]);
  // Design: 900 (line discount) + 900 (document discount) - 300 credit.
  expect(byName.Design.amountAed).toBe(1500);
  expect(byName.Design.vatAed).toBe(75);
  expect(byName.Design.quantity).toBe(2);
  expect(byName.Hosting.amountAed).toBe(200);
  expect(byName.Hosting.vatAed).toBe(10);
  expect(byName.Training.amountAed).toBe(450);
  expect(byName.Training.vatAed).toBe(22.5);
  expect(res.body.totals.amountAed).toBe(2150);
  expect(res.body.totals.vatAed).toBe(107.5);
});

it("T-121: the report total ties to P&L revenue for the same period", async () => {
  const t = await fixture();
  const sales = await t.as.get(`${base(t)}/reports/sales-product-service?${range}`);
  const pl = await t.as.get(`${base(t)}/reports/profit-loss?from=2026-02-01&to=2026-02-28`);
  expect(sales.status, sales.text).toBe(200);
  expect(pl.status, pl.text).toBe(200);
  expect(sales.body.totals.amountAed).toBe(pl.body.sections.revenue.total);
  expect(sales.body.totals.amountAed).toBe(2150);
});
