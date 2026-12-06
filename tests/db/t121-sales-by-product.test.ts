// T-121 - Sales by Product/Service must report net sales: stored line net (after line and
// document discounts), credit notes netted against the same product, VAT equal to the document
// headers (and the VAT 201), and a total that ties to P&L revenue for the period.
import { expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();
const date = "2026-02-10";
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const range = "startDate=2026-02-01&endDate=2026-02-28";

const newTenant = () =>
  h.createTenant({
    companyColumns: {
      emirate: "dubai",
      vat_filing_frequency: "Quarterly",
      vat_period_start_month: 1,
    },
  });

async function draft(t: Tenant, lines: Record<string, unknown>[], other = {}): Promise<string> {
  const res = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Acme",
    date,
    placeOfSupplyEmirate: "dubai",
    lines,
    ...other,
  });
  expect(res.status, res.text).toBe(200);
  return res.body.id;
}

async function issue(t: Tenant, lines: Record<string, unknown>[], other = {}): Promise<string> {
  const id = await draft(t, lines, other);
  const issued = await t.as.patch(`/api/invoices/${id}/status`, { status: "sent" });
  expect(issued.status, issued.text).toBe(200);
  return id;
}

const line = (description: string, quantity: number, unitPrice: number, extra = {}) => ({
  description,
  quantity,
  unitPrice,
  vatRate: 5,
  ...extra,
});

const credit = async (t: Tenant, invoiceId: string, lines?: Record<string, unknown>[]) => {
  const res = await t.as.post(`${base(t)}/invoices/${invoiceId}/credit-note`, {
    date,
    ...(lines ? { lines } : {}),
  });
  expect(res.status, res.text).toBe(201);
  return res.body;
};

async function report(t: Tenant) {
  const res = await t.as.get(`${base(t)}/reports/sales-product-service?${range}`);
  expect(res.status, res.text).toBe(200);
  return res.body;
}

async function plRevenue(t: Tenant): Promise<number> {
  const pl = await t.as.get(`${base(t)}/reports/profit-loss?from=2026-02-01&to=2026-02-28`);
  expect(pl.status, pl.text).toBe(200);
  return pl.body.sections.revenue.total;
}

const byName = (body: any) => Object.fromEntries(body.rows.map((r: any) => [r.productService, r]));

/** Sum of the stored header VAT (credit notes negative) of issued documents. */
async function headerVat(t: Tenant): Promise<number> {
  const [r] = await h.sql<{ v: string }>(
    `SELECT COALESCE(SUM(vat_amount), 0)::text AS v FROM invoices
      WHERE company_id = $1 AND status NOT IN ('draft', 'void', 'cancelled')`,
    [t.company.id]
  );
  return Math.round(Number(r.v) * 100) / 100;
}

async function fixture() {
  const t = await newTenant();
  // A: Design 2 x 500 less a 100 line discount (net 900), Hosting 200.
  const a = await issue(t, [
    line("Design", 2, 500, { discountType: "amount", discountValue: 100 }),
    line("Hosting", 1, 200),
  ]);
  // B: 10% document discount over Design 1000 + Training 500 (net 900 and 450).
  await issue(t, [line("Design", 1, 1000), line("Training", 1, 500)], {
    discountType: "percent",
    discountValue: 10,
  });
  // C: a partial credit of 300 against Design on invoice A.
  await credit(t, a, [line("Design", 1, 300)]);
  return t;
}

it("T-121: rows carry net sales per product with credits netted, no [Credit] rows", async () => {
  const t = await fixture();
  const body = await report(t);
  const rows = byName(body);
  expect(Object.keys(rows).sort()).toEqual(["Design", "Hosting", "Training"]);
  // Design: 900 (line discount) + 900 (document discount) - 300 credit.
  expect(rows.Design.amountAed).toBe(1500);
  expect(rows.Design.vatAed).toBe(75);
  expect(rows.Design.quantity).toBe(2);
  expect(rows.Hosting.amountAed).toBe(200);
  expect(rows.Training.amountAed).toBe(450);
  expect(rows.Training.vatAed).toBe(22.5);
  expect(body.totals.amountAed).toBe(2150);
  expect(body.totals.vatAed).toBe(107.5);
});

it("T-121: the report total ties to P&L revenue, and VAT to the headers and the VAT 201", async () => {
  const t = await fixture();
  const body = await report(t);
  expect(body.totals.amountAed).toBe(await plRevenue(t));
  expect(body.totals.vatAed).toBe(await headerVat(t));
  const vat = await t.as.post(`${base(t)}/vat-returns/generate`, {
    periodStart: "2026-01-01",
    periodEnd: "2026-03-31",
  });
  expect(vat.status, vat.text).toBe(201);
  expect(Number(vat.body.box8TotalVat)).toBe(body.totals.vatAed);
});

it("T-121: a partial credit then a remaining-balance credit nets the products, no extra row", async () => {
  const t = await newTenant();
  const id = await issue(t, [line("Design", 1, 600), line("Training", 1, 400)]);
  await credit(t, id, [line("Design", 1, 100)]);
  let body = await report(t);
  expect(byName(body).Design.amountAed).toBe(500);
  expect(byName(body).Training.amountAed).toBe(400);

  // The remaining 900 is Design 500 + Training 400 (not the original 600/400 split).
  await credit(t, id);
  body = await report(t);
  const rows = byName(body);
  expect(Object.keys(rows).sort()).toEqual(["Design", "Training"]);
  expect(rows.Design.amountAed).toBe(0);
  expect(rows.Training.amountAed).toBe(0);
  expect(body.totals.amountAed).toBe(0);
  expect(body.totals.vatAed).toBe(await headerVat(t));
  expect(await plRevenue(t)).toBe(0);
});

it("T-121: a remaining-balance credit with no matching product line goes to Unallocated credits", async () => {
  const t = await newTenant();
  const id = await issue(t, [line("Design", 1, 1000)]);
  await credit(t, id, [line("Design", 1, 100)]);
  await credit(t, id);
  // Re-treat the original line so the remaining credit has no line of its tax treatment to hit.
  await h.sql(
    `UPDATE invoice_lines SET vat_supply_type = 'zero_rated', vat_rate = 0 WHERE invoice_id = $1`,
    [id]
  );
  const body = await report(t);
  const unallocated = body.rows.find((r: any) => r.unallocated);
  expect(unallocated?.productService).toBe("Unallocated credits");
  expect(unallocated.amountAed).toBe(-900);
  expect(unallocated.vatAed).toBe(-45);
  expect(body.totals.vatAed).toBe(await headerVat(t));
  expect(body.rows.some((r: any) => r.productService.startsWith("[Credit]"))).toBe(false);
});

it("T-121: a renamed product nets under its current name, with its credit lines", async () => {
  const t = await newTenant();
  const [p] = await h.sql<{ id: string }>(
    `INSERT INTO products (company_id, name, unit_price, vat_rate, product_type, track_inventory)
     VALUES ($1, 'Old name', 100, 0.05, 'service', false) RETURNING id`,
    [t.company.id]
  );
  const a = await issue(t, [line("Old name", 1, 300, { productId: p.id })]);
  await h.sql(`UPDATE products SET name = 'New name' WHERE id = $1`, [p.id]);
  await issue(t, [line("New name", 1, 200, { productId: p.id })]);
  await credit(t, a, [line("Old name", 1, 100, { productId: p.id })]);
  const body = await report(t);
  expect(body.rows.map((r: any) => r.productService)).toEqual(["New name"]);
  expect(body.rows[0].amountAed).toBe(400);
  expect(body.totals.amountAed).toBe(await plRevenue(t));
});

it("T-121: a multi-line USD invoice and its credit note tie to P&L at the posted rate", async () => {
  const t = await newTenant();
  const usd = { currency: "USD", exchangeRate: 3.6725 };
  const id = await issue(t, [line("Alpha", 1, 1), line("Beta", 1, 1)], usd);
  expect((await report(t)).totals.amountAed).toBe(7.35);
  expect(await plRevenue(t)).toBe(7.35);
  await credit(t, id, [line("Beta", 1, 1)]);
  const body = await report(t);
  expect(Object.keys(byName(body)).sort()).toEqual(["Alpha", "Beta"]);
  expect(body.totals.amountAed).toBe(await plRevenue(t));
});

it("T-121: reverse-charge, zero-rated, exempt, margin and legacy NULL-net lines tie to the ledger", async () => {
  const t = await newTenant();
  await issue(t, [
    line("Local", 1, 100),
    line("Export", 1, 200, { vatRate: 0, vatSupplyType: "zero_rated" }),
    line("Exempt", 1, 50, { vatRate: 0, vatSupplyType: "exempt" }),
  ]);
  await issue(t, [line("Gold", 1, 1000, { vatRate: 0, vatSupplyType: "reverse_charge" })], {
    reverseCharge: true,
    customerTrn: "100000000000013",
  });
  await issue(t, [line("Used car", 1, 105, { marginScheme: true, marginPurchaseCost: 84 })]);
  const legacy = await issue(t, [
    line("Legacy", 3, 40, { discountType: "amount", discountValue: 20 }),
  ]);
  await h.sql(
    `UPDATE invoice_lines SET net_amount = NULL, document_discount_amount = NULL WHERE invoice_id = $1`,
    [legacy]
  );
  const body = await report(t);
  const rows = byName(body);
  expect(Object.keys(rows).sort()).toEqual([
    "Exempt",
    "Export",
    "Gold",
    "Legacy",
    "Local",
    "Used car",
  ]);
  expect(rows.Local.vatAed).toBe(5);
  expect(rows.Export.vatAed).toBe(0);
  expect(rows.Exempt.vatAed).toBe(0);
  expect(rows.Gold.vatAed).toBe(0);
  expect(rows.Legacy.amountAed).toBe(100);
  expect(rows.Legacy.vatAed).toBe(5);
  expect(body.totals.vatAed).toBe(await headerVat(t));
  expect(body.totals.amountAed).toBe(await plRevenue(t));
});

it("T-121: draft, void and cancelled invoices are not reported", async () => {
  const t = await newTenant();
  await issue(t, [line("Kept", 1, 100)]);
  await draft(t, [line("Draft only", 1, 999)]);
  const voided = await issue(t, [line("Voided", 1, 888)]);
  await h.sql(`UPDATE invoices SET status = 'void' WHERE id = $1`, [voided]);
  const body = await report(t);
  expect(Object.keys(byName(body))).toEqual(["Kept"]);
  expect(body.totals.invoiceCount).toBe(1);
});

it("T-121: a USD partial credit then a remaining credit end every row and the total at 0.00 = P&L", async () => {
  const t = await newTenant();
  const id = await issue(t, [line("Alpha", 1, 1), line("Beta", 1, 1)], {
    currency: "USD",
    exchangeRate: 3.6725,
  });
  await credit(t, id, [line("Alpha", 1, 1)]);
  await credit(t, id);
  const body = await report(t);
  expect(Object.keys(byName(body)).sort()).toEqual(["Alpha", "Beta"]);
  for (const row of body.rows) expect(row.amountAed, row.productService).toBe(0);
  expect(body.totals.amountAed).toBe(0);
  expect(await plRevenue(t)).toBe(0);
});

it("T-121: a foreign lines-mode credit spanning two cost centres of one role ties to P&L", async () => {
  const t = await newTenant();
  const cc = async (code: string) => {
    const r = await t.as.post(`${base(t)}/cost-centers`, { code, name: code });
    expect(r.status, r.text).toBe(201);
    return r.body.id as string;
  };
  const [a, b] = [await cc("A"), await cc("B")];
  const id = await issue(
    t,
    [
      line("Alpha", 1, 1, { costCenterId: a }),
      line("Beta", 1, 1, { costCenterId: b }),
      line("Gamma", 1, 0.5, { costCenterId: b }),
    ],
    { currency: "USD", exchangeRate: 3.6725 }
  );
  await credit(t, id, [
    line("Alpha", 1, 0.5, { costCenterId: a }),
    line("Beta", 1, 0.5, { costCenterId: b }),
  ]);
  const body = await report(t);
  expect(Object.keys(byName(body)).sort()).toEqual(["Alpha", "Beta", "Gamma"]);
  expect(body.totals.amountAed).toBe(await plRevenue(t));
});

it("T-121: a foreign invoice without a usable exchange rate is left out and counted, never 1:1", async () => {
  const t = await newTenant();
  await issue(t, [line("Kept", 1, 100)]);
  const usd = await issue(t, [line("Foreign", 1, 100)], { currency: "USD", exchangeRate: 3.6725 });
  await h.sql(`UPDATE invoices SET exchange_rate = 0 WHERE id = $1`, [usd]);
  const body = await report(t);
  expect(Object.keys(byName(body))).toEqual(["Kept"]);
  expect(body.totals.unconvertedDocumentCount).toBe(1);
});

it("T-121: a platform admin or unassigned firm_admin without access gets 404, like a missing company", async () => {
  const owner = await newTenant();
  const path = (id: string) => `/api/companies/${id}/reports/sales-product-service?${range}`;
  const missingId = "00000000-0000-4000-8000-000000000000";
  for (const actor of [
    await h.createTenant({ name: "T121Fa", firmRole: "firm_admin" }),
    await h.createTenant({ name: "T121Pa", isAdmin: true }),
  ]) {
    const foreign = await actor.as.get(path(owner.company.id));
    const missing = await actor.as.get(path(missingId));
    expect(foreign.status, foreign.text).toBe(404);
    expect(missing.status, missing.text).toBe(404);
    expect({ ...foreign.body, requestId: 0 }).toEqual({ ...missing.body, requestId: 0 });
  }
  // A plain member of another company is stopped earlier by the central RBAC policy: the same 404.
  const stranger = await h.createTenant({ name: "T121Stranger" });
  expect((await stranger.as.get(path(owner.company.id))).status).toBe(404);
});

async function centre(t: Tenant, code: string): Promise<string> {
  const r = await t.as.post(`${base(t)}/cost-centers`, { code, name: code });
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
}

async function usdPartialThenRemaining(t: Tenant, ccs: [string | undefined, string | undefined]) {
  const id = await issue(
    t,
    [
      line("Alpha", 1, 1, ccs[0] ? { costCenterId: ccs[0] } : {}),
      line("Beta", 1, 1, ccs[1] ? { costCenterId: ccs[1] } : {}),
    ],
    { currency: "USD", exchangeRate: 3.6725 }
  );
  await credit(t, id, [line("Alpha", 1, 1, ccs[0] ? { costCenterId: ccs[0] } : {})]);
  await credit(t, id);
  const body = await report(t);
  expect(Object.keys(byName(body)).sort()).toEqual(["Alpha", "Beta"]);
  for (const row of body.rows) expect(row.amountAed, row.productService).toBe(0);
  expect(body.totals.amountAed).toBe(0);
  expect(await plRevenue(t)).toBe(0);
}

it("T-146: a USD partial then remaining credit ends at 0.00 with both lines on one cost centre", async () => {
  const t = await newTenant();
  const a = await centre(t, "A");
  await usdPartialThenRemaining(t, [a, a]);
});

it("T-146: a USD partial then remaining credit ends at 0.00 across two cost centres", async () => {
  const t = await newTenant();
  const [a, b] = [await centre(t, "A"), await centre(t, "B")];
  await usdPartialThenRemaining(t, [a, b]);
});

it("T-146: credits of a document left out for a missing rate are left out too", async () => {
  const t = await newTenant();
  const id = await issue(t, [line("Foreign", 1, 100)], { currency: "USD", exchangeRate: 3.6725 });
  await credit(t, id, [line("Foreign", 1, 40)]);
  await h.sql(`UPDATE invoices SET exchange_rate = 0 WHERE id = $1`, [id]);
  const body = await report(t);
  expect(body.rows).toEqual([]);
  expect(body.totals.unconvertedDocumentCount).toBe(2);
});

const usd = { currency: "USD", exchangeRate: 3.6725 };

it("T-147: a posted foreign credit that booked no income nets nothing, never a recomputed conversion", async () => {
  const t = await newTenant();
  const id = await issue(t, [line("Alpha", 1, 1), line("Beta", 1, 1)], usd);
  const cn = await credit(t, id, [line("Alpha", 1, 1)]);
  // Move the credit's revenue legs off the income accounts: the entry stays posted, with no income.
  await h.sql(
    `UPDATE journal_lines SET account_id = (
       SELECT id FROM accounts WHERE company_id = $1 AND type <> 'income' LIMIT 1)
      WHERE entry_id IN (SELECT id FROM journal_entries
                          WHERE company_id = $1 AND source = 'invoice' AND source_id = $2)
        AND account_id IN (SELECT id FROM accounts WHERE company_id = $1 AND type = 'income')`,
    [t.company.id, cn.id]
  );
  const body = await report(t);
  expect(Object.keys(byName(body)).sort()).toEqual(["Alpha", "Beta"]);
  expect(body.totals.amountAed).toBe(7.35);
  expect(body.totals.amountAed).toBe(await plRevenue(t));
});

it("T-147: a credit left out for a missing rate takes nothing off the lines a remaining credit spreads over", async () => {
  const t = await newTenant();
  const id = await issue(t, [line("Alpha", 1, 1), line("Beta", 1, 1)], usd);
  const partial = await credit(t, id, [line("Alpha", 1, 1)]);
  await credit(t, id);
  await h.sql(`UPDATE invoices SET exchange_rate = 0 WHERE id = $1`, [partial.id]);
  const body = await report(t);
  const rows = byName(body);
  expect(Object.keys(rows).sort()).toEqual(["Alpha", "Beta"]);
  expect(body.totals.unconvertedDocumentCount).toBe(1);
  // The left-out credit leaves both lines uncredited, so the remaining credit splits evenly.
  expect(Math.abs(rows.Alpha.amountAed - rows.Beta.amountAed)).toBeLessThanOrEqual(0.02);
  expect(rows.Alpha.amountAed).toBeGreaterThan(1.8);
});

/** An inventory-type (goods) product that posts to the chart's default sales account. */
async function goodsProduct(t: Tenant, name: string): Promise<string> {
  const [p] = await h.sql<{ id: string }>(
    `INSERT INTO products (company_id, name, unit_price, vat_rate, product_type, track_inventory)
     VALUES ($1, $2, 1, 0.05, 'inventory', false) RETURNING id`,
    [t.company.id, name]
  );
  return p.id;
}

it("T-147: unlinked lines on three cost centres, fully credited, each row ends at 0.00 (per-leg fils)", async () => {
  const t = await newTenant();
  const [a, b, c] = [await centre(t, "A"), await centre(t, "B"), await centre(t, "C")];
  // Unlinked lines post to Service Revenue (4020), not to the line's stored (null) account.
  // The legs post 4 + 107 + 220 fils; spreading their 331 by net would give 4 / 106 / 221.
  const id = await issue(
    t,
    [
      line("Alpha", 1, 0.01, { costCenterId: a }),
      line("Beta", 1, 0.29, { costCenterId: b }),
      line("Gamma", 1, 0.6, { costCenterId: c }),
    ],
    usd
  );
  let rows = byName(await report(t));
  expect([rows.Alpha.amountAed, rows.Beta.amountAed, rows.Gamma.amountAed]).toEqual([
    0.04, 1.07, 2.2,
  ]);
  await credit(t, id, [
    line("Alpha", 1, 0.01, { costCenterId: a }),
    line("Beta", 1, 0.29, { costCenterId: b }),
    line("Gamma", 1, 0.6, { costCenterId: c }),
  ]);
  const body = await report(t);
  rows = byName(body);
  expect(Object.keys(rows).sort()).toEqual(["Alpha", "Beta", "Gamma"]);
  for (const row of body.rows) expect(row.amountAed, row.productService).toBe(0);
  expect(body.totals.amountAed).toBe(await plRevenue(t));
});

it("T-147: a partial credit on two cost centres leaves each product its own leg's fils", async () => {
  const t = await newTenant();
  const [a, b] = [await centre(t, "A"), await centre(t, "B")];
  const id = await issue(
    t,
    [
      line("Alpha", 1, 1, { costCenterId: a }),
      line("Beta", 1, 1, { costCenterId: b }),
      line("Gamma", 1, 0.5, { costCenterId: b }),
    ],
    usd
  );
  await credit(t, id, [
    line("Alpha", 1, 1, { costCenterId: a }),
    line("Beta", 1, 0.5, { costCenterId: b }),
  ]);
  const body = await report(t);
  const rows = byName(body);
  // Legs: A 367, B 551 (Beta 367 + Gamma 184); credit: A 367, B 184 (0.50 x 3.6725).
  expect(rows.Alpha.amountAed).toBe(0);
  expect(rows.Beta.amountAed).toBe(1.83);
  expect(rows.Gamma.amountAed).toBe(1.84);
  expect(body.totals.amountAed).toBe(await plRevenue(t));
});

it("T-147: a goods line and an unlinked line post to different accounts, so the total ties to GL", async () => {
  const t = await newTenant();
  const goods = await goodsProduct(t, "Widget");
  await issue(t, [line("Widget", 1, 1, { productId: goods }), line("Consulting", 1, 1)], usd);
  const body = await report(t);
  // 4010 and 4020 each convert 1.00 x 3.6725 on their own: 3.67 + 3.67.
  expect(Object.keys(byName(body)).sort()).toEqual(["Consulting", "Widget"]);
  expect(body.totals.amountAed).toBe(7.34);
  expect(body.totals.amountAed).toBe(await plRevenue(t));
});

it("T-147: a goods line with no account and a line naming 4010 are both reported correctly", async () => {
  const t = await newTenant();
  const goods = await goodsProduct(t, "Widget");
  const std = (await accountByCode(t, "4010")).id;
  const id = await issue(
    t,
    [
      line("Widget", 1, 1, { productId: goods }),
      line("Named", 1, 1, { revenueAccountId: std }),
      line("Other", 1, 1),
    ],
    usd
  );
  let body = await report(t);
  let rows = byName(body);
  expect(Object.keys(rows).sort()).toEqual(["Named", "Other", "Widget"]);
  expect(rows.Widget.amountAed).toBe(3.67);
  expect(rows.Named.amountAed).toBe(3.67);
  expect(rows.Other.amountAed).toBe(3.67);
  expect(body.totals.amountAed).toBe(await plRevenue(t));
  await credit(t, id, [line("Named", 1, 1, { revenueAccountId: std })]);
  body = await report(t);
  rows = byName(body);
  expect(rows.Named.amountAed).toBe(0);
  expect(rows.Widget.amountAed).toBe(3.67);
  expect(rows.Other.amountAed).toBe(3.67);
  expect(body.totals.amountAed).toBe(await plRevenue(t));
});

/** Credit posting reads the stored lines, so an unnamed credit line spreads over every leg by net. */
async function goodsPlusServiceCredit(t: Tenant, extra: Record<string, unknown>) {
  const goods = await goodsProduct(t, "Widget");
  const id = await issue(
    t,
    [line("Widget", 1, 1, { productId: goods, ...extra }), line("Consulting", 1, 1, { ...extra })],
    usd
  );
  await credit(t, id, [
    line("Widget", 1, 0.5, { productId: goods, ...extra }),
    line("Consulting", 1, 0.2, { ...extra }),
  ]);
  const body = await report(t);
  const rows = byName(body);
  expect(Object.keys(rows).sort()).toEqual(["Consulting", "Widget"]);
  // The credit's 0.70 posts 257 fils over both legs; by net Widget takes 184 and Consulting 73.
  expect(rows.Widget.amountAed).toBe(1.83);
  expect(rows.Consulting.amountAed).toBe(2.94);
  expect(body.totals.amountAed).toBe(await plRevenue(t));
}

it("T-147: an unnamed credit of a goods and a service line spreads the posted base by net", async () => {
  await goodsPlusServiceCredit(await newTenant(), {});
});

it("T-147: the same on one cost centre with two posted accounts", async () => {
  const t = await newTenant();
  await goodsPlusServiceCredit(t, { costCenterId: await centre(t, "A") });
});

it("T-147: a foreign credit of a standard-rated line the GL posted to 4060 ties to P&L", async () => {
  const t = await newTenant();
  // A 5% line whose income account is overridden to 4060: its role is standard, the ledger's is 4060.
  const acc = (await accountByCode(t, "4060")).id;
  const id = await issue(t, [line("Export", 1, 100, { revenueAccountId: acc })], usd);
  await credit(t, id, [line("Export", 1, 40, { revenueAccountId: acc })]);
  const posted = await h.sql<{ code: string }>(
    `SELECT DISTINCT a.code FROM journal_entries je
       JOIN journal_lines jl ON jl.entry_id = je.id JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.source = 'invoice' AND a.type = 'income'`,
    [t.company.id]
  );
  expect(posted.map((r) => r.code)).toEqual(["4060"]);
  const body = await report(t);
  expect(Object.keys(byName(body))).toEqual(["Export"]);
  expect(body.rows[0].amountAed).toBe(220.35);
  expect(body.totals.amountAed).toBe(await plRevenue(t));
});

/** Both rows' credit shares are within one fil of each other and the total ties to the P&L. */
async function expectEvenCredit(t: Tenant, first: string, second: string) {
  const body = await report(t);
  const rows = byName(body);
  // Each line is 100 x 3.6725 = 367.25 on its own leg; 20 x 3.6725 = 73.45 of credit splits evenly.
  expect(Math.abs(rows[first].amountAed - rows[second].amountAed)).toBeLessThan(0.0105);
  expect([rows[first].amountAed, rows[second].amountAed].sort()).toEqual([330.52, 330.53]);
  expect(body.totals.amountAed).toBe(661.05);
  expect(body.totals.amountAed).toBe(await plRevenue(t));
}

it("T-159: an unnamed line with no centre beside a centre line on the same account spreads the credit by net", async () => {
  const t = await newTenant();
  const x = await centre(t, "X");
  const widget = await goodsProduct(t, "Widget");
  const gadget = await goodsProduct(t, "Gadget");
  const id = await issue(
    t,
    [
      line("Widget", 100, 1, { productId: widget, costCenterId: x }),
      line("Gadget", 100, 1, { productId: gadget }),
    ],
    usd
  );
  await credit(t, id, [
    line("Widget", 10, 1, { productId: widget, costCenterId: x }),
    line("Gadget", 10, 1, { productId: gadget }),
  ]);
  await expectEvenCredit(t, "Widget", "Gadget");
});

it("T-159: a named line beside an unnamed one with no centre does not claim its account's bucket", async () => {
  const t = await newTenant();
  const widget = await goodsProduct(t, "Widget");
  // 4035 is reserved for out-of-scope revenue, so the custom income account uses another code.
  const [custom] = await h.sql<{ id: string }>(
    `INSERT INTO accounts (company_id, code, name_en, type, sub_type, is_active)
     VALUES ($1, '4036', 'Setup income', 'income', 'revenue', true) RETURNING id`,
    [t.company.id]
  );
  const id = await issue(
    t,
    [
      line("Widget", 100, 1, { productId: widget }),
      line("Setup", 100, 1, { revenueAccountId: custom.id }),
    ],
    usd
  );
  await credit(t, id, [
    line("Widget", 10, 1, { productId: widget }),
    line("Setup", 10, 1, { revenueAccountId: custom.id }),
  ]);
  await expectEvenCredit(t, "Widget", "Setup");
});

it("T-159: one named account posted in a centre and with no centre spreads the credit by net", async () => {
  const t = await newTenant();
  const x = await centre(t, "X");
  const [custom] = await h.sql<{ id: string }>(
    `INSERT INTO accounts (company_id, code, name_en, type, sub_type, is_active)
     VALUES ($1, '4036', 'Setup income', 'income', 'revenue', true) RETURNING id`,
    [t.company.id]
  );
  const named = { revenueAccountId: custom.id };
  const id = await issue(
    t,
    [line("Widget", 100, 1, { ...named, costCenterId: x }), line("Gadget", 100, 1, { ...named })],
    usd
  );
  await credit(t, id, [
    line("Widget", 10, 1, { ...named, costCenterId: x }),
    line("Gadget", 10, 1, { ...named }),
  ]);
  await expectEvenCredit(t, "Widget", "Gadget");
});

it("T-312: malformed dates answer 400, valid ranges and the from/to aliases still work", async () => {
  const t = await newTenant();
  await issue(t, [line("Kept", 1, 100)]);
  const get = (qs: string) => t.as.get(`${base(t)}/reports/sales-product-service?${qs}`);
  expect((await get("startDate=abc")).status).toBe(400);
  expect((await get("endDate=2026-13-45")).status).toBe(400);
  expect((await get("from=nope")).status).toBe(400);
  expect((await get("to=2026-02-30")).status).toBe(400);
  const canonical = await get(range);
  expect(canonical.status, canonical.text).toBe(200);
  const alias = await get("from=2026-02-01&to=2026-02-28");
  expect(alias.status, alias.text).toBe(200);
  expect(alias.body).toEqual(canonical.body);
  expect(Object.keys(byName(canonical.body))).toEqual(["Kept"]);
  const open = await get("");
  expect(open.status, open.text).toBe(200);
  expect(open.body.period).toEqual({ startDate: null, endDate: null });
});
