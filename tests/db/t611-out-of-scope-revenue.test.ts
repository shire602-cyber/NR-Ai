/**
 * T-611: out-of-scope sales are revenue (account 4035 Out-of-Scope Sales), not other income
 * (4030). Out-of-scope history posted to 4030 before T-611 is not moved, and credit notes
 * against it reverse to 4030.
 */
import { expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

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

async function issueOos(t: Tenant, price: number) {
  const draft = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Offshore Ltd",
    date,
    placeOfSupplyEmirate: "dubai",
    lines: [
      {
        description: "Overseas",
        quantity: 1,
        unitPrice: price,
        vatRate: 0,
        vatSupplyType: "out_of_scope",
      },
    ],
  });
  expect(draft.status, draft.text).toBe(200);
  const sent = await t.as.patch(`/api/invoices/${draft.body.id}/status`, { status: "sent" });
  expect(sent.status, sent.text).toBe(200);
  return draft.body.id as string;
}

async function incomeLegs(t: Tenant, entryFilter: string, param: string) {
  const rows = await h.sql<{ code: string; net: string }>(
    `SELECT a.code, (SUM(jl.credit) - SUM(jl.debit))::text AS net
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND a.type = 'income' AND ${entryFilter}
      GROUP BY a.code ORDER BY a.code`,
    [t.company.id, param]
  );
  return Object.fromEntries(rows.map((r) => [r.code, Number(r.net)]));
}

it("T-611: an out-of-scope invoice posts to 4035 and reports as revenue, not other income", async () => {
  const t = await newTenant();
  const id = await issueOos(t, 800);
  expect(await incomeLegs(t, "je.source_id = $2", id)).toEqual({ "4035": 800 });

  const pl = await t.as.get(`${base(t)}/reports/profit-loss?from=2026-11-01&to=2026-11-30`);
  expect(pl.status, pl.text).toBe(200);
  expect(pl.body.revenue).toBe(800);
  expect(pl.body.otherIncome).toBe(0);
  expect(pl.body.sections.revenue.lines.map((l: any) => [l.accountCode, l.amount])).toEqual([
    ["4035", 800],
  ]);
  expect(pl.body.sections.otherIncome.lines).toEqual([]);

  const tb = await t.as.get(`${base(t)}/reports/trial-balance?from=2026-11-01&to=2026-11-30`);
  expect(tb.status, tb.text).toBe(200);
  expect(tb.body.isBalanced).toBe(true);
});

it("T-611: a credit note against a pre-T-611 invoice on 4030 reverses 4030", async () => {
  const t = await newTenant();
  const id = await issueOos(t, 500);
  // Simulate history: the invoice's revenue leg sits on 4030 (Other Income), as before T-611.
  const a4030 = await accountByCode(t, "4030");
  const a4035 = await accountByCode(t, "4035");
  await h.sql(`UPDATE journal_lines SET account_id = $1 WHERE account_id = $2`, [
    a4030.id,
    a4035.id,
  ]);
  const cn = await t.as.post(`${base(t)}/invoices/${id}/credit-note`, { date });
  expect(cn.status, cn.text).toBe(201);
  expect(await incomeLegs(t, "je.id = $2", cn.body.journalEntryId)).toEqual({ "4030": -500 });
  expect(await incomeLegs(t, "je.source_id = $2", id)).toEqual({ "4030": 500 });
});

it("T-611: a tenant 4035 that is not a revenue account is refused, never posted into", async () => {
  const t = await newTenant();
  await h.sql(
    `INSERT INTO accounts (company_id, code, name_en, type, sub_type, is_system_account)
     VALUES ($1, '4035', 'Custom bank', 'asset', 'bank', false)`,
    [t.company.id]
  );
  const draft = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Offshore Ltd",
    date,
    placeOfSupplyEmirate: "dubai",
    lines: [
      {
        description: "Overseas",
        quantity: 1,
        unitPrice: 100,
        vatRate: 0,
        vatSupplyType: "out_of_scope",
      },
    ],
  });
  expect(draft.status, draft.text).toBe(200);
  const sent = await t.as.patch(`/api/invoices/${draft.body.id}/status`, { status: "sent" });
  expect(sent.status, sent.text).toBe(422);
  expect(sent.text).toContain("OUT_OF_SCOPE_ACCOUNT_INVALID");
});

it("T-611: a tenant's own income account on 4035 is not reclassified, and out-of-scope sales are refused", async () => {
  const t = await newTenant();
  const [custom] = await h.sql<{ id: string }>(
    `INSERT INTO accounts (company_id, code, name_en, type, sub_type, is_system_account)
     VALUES ($1, '4035', 'Setup income', 'income', 'revenue', false) RETURNING id`,
    [t.company.id]
  );
  const draft = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Acme LLC",
    date,
    placeOfSupplyEmirate: "dubai",
    currency: "USD",
    exchangeRate: 3.6725,
    lines: [
      {
        description: "Setup",
        quantity: 1,
        unitPrice: 1000,
        vatRate: 5,
        revenueAccountId: custom.id,
      },
    ],
  });
  expect(draft.status, draft.text).toBe(200);
  const sent = await t.as.patch(`/api/invoices/${draft.body.id}/status`, { status: "sent" });
  expect(sent.status, sent.text).toBe(200);

  // VAT 201: the standard-rated sale stays in Box 1 (Dubai), nothing is excluded as out of scope.
  const vat = await t.as.get(`${base(t)}/reports/vat-return?from=2026-11-01&to=2026-11-30`);
  expect(vat.status, vat.text).toBe(200);
  expect(vat.body.boxes.box1bDubaiAmount).toBe(3672.5);

  // A full foreign credit note reads the posted net by role: still standard, reversed on 4035.
  const cn = await t.as.post(`${base(t)}/invoices/${draft.body.id}/credit-note`, { date });
  expect(cn.status, cn.text).toBe(201);
  const vat2 = await t.as.get(`${base(t)}/reports/vat-return?from=2026-11-01&to=2026-11-30`);
  expect(vat2.body.boxes.box1bDubaiAmount).toBe(0);

  // An out-of-scope invoice is refused: the tenant must recode their account first.
  const oos = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Offshore Ltd",
    date,
    placeOfSupplyEmirate: "dubai",
    lines: [
      {
        description: "Overseas",
        quantity: 1,
        unitPrice: 100,
        vatRate: 0,
        vatSupplyType: "out_of_scope",
      },
    ],
  });
  expect(oos.status, oos.text).toBe(200);
  const refused = await t.as.patch(`/api/invoices/${oos.body.id}/status`, { status: "sent" });
  expect(refused.status, refused.text).toBe(422);
  expect(refused.text).toContain("OUT_OF_SCOPE_ACCOUNT_INVALID");
});
