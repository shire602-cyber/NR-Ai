// T-155 - a full credit of a mixed-bucket foreign invoice must not be refused (or overshoot) because
// the invoice posts goods (4010) and service (4020) as two buckets, each rounded on its own, while
// the credit converts its lines as one bucket. At 3.6725 two 1.00 lines are 367 + 367 = 734 fils,
// but 2.00 x 3.6725 is 734.5. The credit must cap at the posted legs and net every account to zero.
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const date = "2026-02-10";
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

const newTenant = () =>
  h.createTenant({
    companyColumns: {
      emirate: "dubai",
      vat_filing_frequency: "Quarterly",
      vat_period_start_month: 1,
    },
  });

async function goodsProduct(t: Tenant): Promise<string> {
  const [p] = await h.sql<{ id: string }>(
    `INSERT INTO products (company_id, name, unit_price, vat_rate, product_type, track_inventory)
     VALUES ($1, 'Widget', 1, 0.05, 'inventory', false) RETURNING id`,
    [t.company.id]
  );
  return p.id;
}

async function issue(t: Tenant, goods: number, service: number, currency: string, rate: number) {
  const productId = await goodsProduct(t);
  const draft = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Mixed FX LLC",
    date,
    placeOfSupplyEmirate: "dubai",
    currency,
    exchangeRate: rate,
    lines: [
      { description: "Widget", quantity: 1, unitPrice: goods, vatRate: 5, productId },
      { description: "Consulting", quantity: 1, unitPrice: service, vatRate: 5 },
    ],
  });
  expect(draft.status, draft.text).toBe(200);
  const issued = await t.as.patch(`/api/invoices/${draft.body.id}/status`, { status: "sent" });
  expect(issued.status, issued.text).toBe(200);
  return draft.body.id as string;
}

/** Net debit - credit in fils per account code over every posted entry of the company. */
async function nets(t: Tenant): Promise<Record<string, number>> {
  const rows = await h.sql<{ code: string; net: string }>(
    `SELECT a.code, SUM(jl.debit - jl.credit)::text AS net
       FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
       JOIN journal_entries je ON je.id = jl.entry_id
      WHERE je.company_id = $1 AND je.status = 'posted' GROUP BY a.code`,
    [t.company.id]
  );
  return Object.fromEntries(rows.map((r) => [r.code, Math.round(Number(r.net) * 100)]));
}

const cases: Array<[string, number, number, string, number]> = [
  ["USD 1.00 + 1.00 at 3.6725", 1, 1, "USD", 3.6725],
  ["USD 1.00 + 3.00 at 3.6725", 1, 3, "USD", 3.6725],
  ["EUR 2.50 + 1.10 at 4.0125", 2.5, 1.1, "EUR", 4.0125],
  ["USD 0.01 + 0.01 at 3.6725", 0.01, 0.01, "USD", 3.6725],
  ["GBP 10.01 + 20.03 at 4.6875", 10.01, 20.03, "GBP", 4.6875],
];

describe("T-155 full credit of a mixed foreign invoice", () => {
  for (const [label, goods, service, currency, rate] of cases) {
    it(`posts and nets to zero (${label})`, async () => {
      const t = await newTenant();
      const id = await issue(t, goods, service, currency, rate);
      const before = await nets(t);
      expect(before["4010"], "goods bucket posted").toBeLessThan(0);
      expect(before["4020"], "service bucket posted").toBeLessThan(0);

      const cn = await t.as.post(`${base(t)}/invoices/${id}/credit-note`, { date });
      expect(cn.status, cn.text).toBe(201);

      const after = await nets(t);
      expect((after["4010"] ?? 0) + (after["4020"] ?? 0), "revenue nets to 0").toBe(0);
      expect(after["4010"] ?? 0).toBe(0);
      expect(after["4020"] ?? 0).toBe(0);
      expect(after["2020"] ?? 0, "output VAT nets to 0").toBe(0);
      expect(after["1040"] ?? 0, "A/R nets to 0").toBe(0);
      expect(Object.keys(after).filter((c) => /^(4|7)/.test(c) && after[c] !== 0)).toEqual([]);
    });

    it(`posts a line credit then the remainder (${label})`, async () => {
      const t = await newTenant();
      const id = await issue(t, goods, service, currency, rate);
      const first = await t.as.post(`${base(t)}/invoices/${id}/credit-note`, {
        date,
        lines: [{ description: "Widget", quantity: 1, unitPrice: goods, vatRate: 5 }],
      });
      expect(first.status, first.text).toBe(201);
      const rest = await t.as.post(`${base(t)}/invoices/${id}/credit-note`, { date });
      expect(rest.status, rest.text).toBe(201);
      const after = await nets(t);
      expect(after["4010"] ?? 0).toBe(0);
      expect(after["4020"] ?? 0).toBe(0);
      expect(after["2020"] ?? 0).toBe(0);
      expect(after["1040"] ?? 0).toBe(0);
    });
  }

  it("a full credit given as explicit lines for the whole invoice also posts", async () => {
    const t = await newTenant();
    const id = await issue(t, 1, 1, "USD", 3.6725);
    const cn = await t.as.post(`${base(t)}/invoices/${id}/credit-note`, {
      date,
      lines: [
        { description: "Widget", quantity: 1, unitPrice: 1, vatRate: 5 },
        { description: "Consulting", quantity: 1, unitPrice: 1, vatRate: 5 },
      ],
    });
    expect(cn.status, cn.text).toBe(201);
    const after = await nets(t);
    expect(after["4010"] ?? 0).toBe(0);
    expect(after["4020"] ?? 0).toBe(0);
    expect(after["2020"] ?? 0).toBe(0);
    expect(after["1040"] ?? 0).toBe(0);
  });
});
