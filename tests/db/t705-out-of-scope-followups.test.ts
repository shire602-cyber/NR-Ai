/**
 * T-705 (T-611 follow-ups): a foreign out-of-scope invoice posts to system 4035 in base amounts and
 * a full credit note nets it to 0 with nothing in any VAT 201 box; Sales by Product classifies a
 * tenant's own (non-system) 4035 as standard sales and the system 4035 as out-of-scope revenue.
 */
import { expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const date = "2026-11-10";
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

const newTenant = () =>
  h.createTenant({
    companyColumns: {
      emirate: "dubai",
      trn_vat_number: "100000000000013",
      vat_filing_frequency: "Quarterly",
      vat_period_start_month: 1,
    },
  });

async function foreignInvoice(
  t: Tenant,
  currency: string,
  rate: number,
  line: Record<string, unknown>
) {
  const rr = await t.as.post(`${base(t)}/exchange-rates`, {
    fromCurrency: currency,
    toCurrency: "AED",
    rate,
    effectiveDate: "2026-10-01",
  });
  expect(rr.status, rr.text).toBe(201);
  const draft = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Offshore Ltd",
    date,
    placeOfSupplyEmirate: "dubai",
    currency,
    exchangeRate: rate,
    lines: [{ description: "Service", quantity: 1, unitPrice: 1000, ...line }],
  });
  expect(draft.status, draft.text).toBe(200);
  const sent = await t.as.patch(`/api/invoices/${draft.body.id}/status`, { status: "sent" });
  expect(sent.status, sent.text).toBe(200);
  return draft.body.id as string;
}

async function net4035(t: Tenant) {
  const rows = await h.sql<{ net: string }>(
    `SELECT COALESCE(SUM(jl.credit) - SUM(jl.debit), 0)::text AS net
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND a.code = '4035'`,
    [t.company.id]
  );
  return Number(rows[0].net);
}

it("T-705: a USD out-of-scope invoice posts base AED to 4035; a full credit note nets 4035 and every VAT 201 box to 0", async () => {
  const t = await newTenant();
  const id = await foreignInvoice(t, "USD", 3.6725, {
    vatRate: 0,
    vatSupplyType: "out_of_scope",
  });
  expect(await net4035(t)).toBe(3672.5);
  const sys = await h.sql<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM accounts
      WHERE company_id = $1 AND code = '4035' AND is_system_account = true AND type = 'income'`,
    [t.company.id]
  );
  expect(sys[0].n).toBe("1");

  const during = await t.as.get(`${base(t)}/reports/vat-return?from=2026-11-01&to=2026-11-30`);
  expect(during.status, during.text).toBe(200);
  expect(during.body.boxes.box1bDubaiAmount).toBe(0);
  expect(during.body.boxes.box1bDubaiVat).toBe(0);

  const cn = await t.as.post(`${base(t)}/invoices/${id}/credit-note`, { date });
  expect(cn.status, cn.text).toBe(201);
  expect(await net4035(t)).toBe(0);

  const after = await t.as.get(`${base(t)}/reports/vat-return?from=2026-11-01&to=2026-11-30`);
  expect(after.status, after.text).toBe(200);
  // Out of scope is not reported: no box holds the 3,672.50 on either side of the credit note.
  for (const body of [during.body, after.body]) {
    for (const [box, value] of Object.entries(body.boxes as Record<string, unknown>)) {
      if (typeof value === "number") expect(value, box).toBe(0);
    }
  }

  const { computeVat201 } = await import("../../server/tax/vat-engine");
  const vat = await computeVat201({
    companyId: t.company.id,
    from: new Date("2026-11-01T00:00:00Z"),
    to: new Date("2026-11-30T23:59:59Z"),
    allowIncomplete: true,
  });
  expect(vat.boxesFils.box1bDubaiAmount + vat.boxesFils.box1bDubaiAdj).toBe(0);
  expect(vat.boxesFils.box1bDubaiVat).toBe(0);
});

it("T-705: Sales by Product reads a custom non-system 4035 as standard sales and the system 4035 as out-of-scope revenue", async () => {
  const { postedRevenue } = await import("../../server/reporting/sales-by-product");
  const { salesByProductService } = await import("../../server/reporting/sales-by-product");

  // Tenant A: its own income account on code 4035 (is_system_account = false), used on a line.
  const a = await newTenant();
  const [custom] = await h.sql<{ id: string }>(
    `INSERT INTO accounts (company_id, code, name_en, type, sub_type, is_system_account)
     VALUES ($1, '4035', 'Setup income', 'income', 'revenue', false) RETURNING id`,
    [a.company.id]
  );
  // The tenant's own 4035 is refused only when the out-of-scope default account is looked up by
  // code (getOrCreateAccount); a line that names the account itself posts to it (see t611).
  const idA = await foreignInvoice(a, "GBP", 4.6, { vatRate: 5, revenueAccountId: custom.id });
  const cnA = await a.as.post(`${base(a)}/invoices/${idA}/credit-note`, { date });
  expect(cnA.status, cnA.text).toBe(201);
  const postedA = (await postedRevenue(a.company.id, [cnA.body.id as string])).get(
    cnA.body.id as string
  );
  expect([...(postedA?.keys() ?? [])]).toEqual(["standard_sales"]);
  // A named custom account is its own bucket (the default 4010 is the unnamed "" bucket).
  expect([...(postedA?.get("standard_sales")?.keys() ?? [])]).toEqual([`|${custom.id}`]);
  const repA = await salesByProductService(a.company.id, {});
  expect(repA.totals.amountAed).toBe(0);
  expect(repA.totals.vatAed).toBe(0);

  // Tenant B: the system 4035 (created by posting an out-of-scope sale) is out-of-scope revenue.
  const b = await newTenant();
  const idB = await foreignInvoice(b, "GBP", 4.6, { vatRate: 0, vatSupplyType: "out_of_scope" });
  const cnB = await b.as.post(`${base(b)}/invoices/${idB}/credit-note`, { date });
  expect(cnB.status, cnB.text).toBe(201);
  const postedB = (await postedRevenue(b.company.id, [cnB.body.id as string])).get(
    cnB.body.id as string
  );
  expect([...(postedB?.keys() ?? [])]).toEqual(["out_of_scope_revenue"]);
  const repB = await salesByProductService(b.company.id, {});
  expect(repB.totals.amountAed).toBe(0);
});
