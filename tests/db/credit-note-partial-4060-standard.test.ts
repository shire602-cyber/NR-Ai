// CN-4060 - a partial credit note against a standard-rated line that the GL override posted to
// account 4060 (the zero-rated sales account). The invoice charged 5% VAT, so output VAT sits in
// Box 1; the credit must find the leg the invoice really posted (4060) rather than infer a
// standard-sales account from the VAT rate, which used to throw CREDIT_LINE_NOT_ON_INVOICE.
import { expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();
const date = "2026-01-20";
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

const stdLine = (price: number) => ({
  description: "Services",
  quantity: 1,
  unitPrice: price,
  vatRate: 5,
});

async function issueOn4060(t: Tenant, price: number, currency = "AED", rate?: number) {
  const acc = (await accountByCode(t, "4060")).id;
  const draft = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Override LLC",
    date,
    placeOfSupplyEmirate: "dubai",
    currency,
    ...(rate ? { exchangeRate: rate } : {}),
    lines: [{ ...stdLine(price), revenueAccountId: acc }],
  });
  expect(draft.status, draft.text).toBe(200);
  const issued = await t.as.patch(`/api/invoices/${draft.body.id}/status`, { status: "sent" });
  expect(issued.status, issued.text).toBe(200);
  return draft.body.id as string;
}

const creditUrl = (t: Tenant, id: string) => `${base(t)}/invoices/${id}/credit-note`;

/** Net debit - credit per account code for one journal entry. */
async function legs(entryId: string): Promise<Record<string, number>> {
  const rows = await h.sql<{ code: string; net: number }>(
    `SELECT a.code, SUM(jl.debit - jl.credit)::float8 AS net
       FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
      WHERE jl.entry_id = $1::uuid GROUP BY a.code`,
    [entryId]
  );
  return Object.fromEntries(rows.map((r) => [r.code, Math.round(r.net * 100) / 100]));
}

async function glNet(t: Tenant, code: string): Promise<number> {
  const [r] = await h.sql<{ net: number }>(
    `SELECT COALESCE(SUM(jl.debit - jl.credit), 0)::float8 AS net
       FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
       JOIN journal_entries je ON je.id = jl.entry_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND a.code = $2`,
    [t.company.id, code]
  );
  return Math.round(r.net * 100) / 100;
}

async function vat201(t: Tenant) {
  const res = await t.as.post(`${base(t)}/vat-returns/generate`, {
    periodStart: "2026-01-01",
    periodEnd: "2026-03-31",
  });
  expect(res.status, res.text).toBe(201);
  return res.body;
}

it("CN-4060: a partial credit of a standard-rated line posted to 4060 reverses 4060, output VAT and AR", async () => {
  const t = await newTenant();
  const id = await issueOn4060(t, 1000);
  const cn = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(400)] });
  expect(cn.status, cn.text).toBe(201);
  expect(Number(cn.body.vatAmount)).toBe(-20);
  expect(await legs(cn.body.journalEntryId)).toEqual({ "4060": 400, "2020": 20, "1040": -420 });
  expect(await glNet(t, "4060")).toBe(-600);
  expect(await glNet(t, "2020")).toBe(-30);
  expect(await glNet(t, "1040")).toBe(630);
});

it("CN-4060: Box 1 output VAT falls by the credited VAT (by emirate), Box 4 is untouched", async () => {
  const t = await newTenant();
  const id = await issueOn4060(t, 1000);
  const before = await vat201(t);
  expect(Number(before.box1bDubaiVat)).toBe(50);
  expect(Number(before.box1bDubaiAmount)).toBe(1000);
  expect(Number(before.box4ZeroRatedAmount)).toBe(0);

  const cn = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(400)] });
  expect(cn.status, cn.text).toBe(201);
  const after = await vat201(t);
  expect(Number(after.box1bDubaiVat)).toBe(30);
  expect(Number(after.box1bDubaiAmount)).toBe(600);
  expect(Number(after.box4ZeroRatedAmount)).toBe(0);
  expect(Number(after.box8TotalVat)).toBe(30);
});

it("CN-4060: a full credit with no lines still posts and clears Box 1", async () => {
  const t = await newTenant();
  const id = await issueOn4060(t, 1000);
  const cn = await t.as.post(creditUrl(t, id), { date });
  expect(cn.status, cn.text).toBe(201);
  expect(await legs(cn.body.journalEntryId)).toEqual({ "4060": 1000, "2020": 50, "1040": -1050 });
  const v = await vat201(t);
  expect(Number(v.box1bDubaiVat)).toBe(0);
  expect(Number(v.box1bDubaiAmount)).toBe(0);
  expect(Number(v.box4ZeroRatedAmount)).toBe(0);
});

it("CN-4060: a second partial credit after the first, then the remainder, leaves every account at zero", async () => {
  const t = await newTenant();
  const id = await issueOn4060(t, 1000);
  const first = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(400)] });
  expect(first.status, first.text).toBe(201);
  const second = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(300)] });
  expect(second.status, second.text).toBe(201);
  expect(await legs(second.body.journalEntryId)).toEqual({ "4060": 300, "2020": 15, "1040": -315 });
  const mid = await vat201(t);
  expect(Number(mid.box1bDubaiVat)).toBe(15);
  expect(Number(mid.box1bDubaiAmount)).toBe(300);

  const over = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(400)] });
  expect(over.status, over.text).toBe(409);

  const rest = await t.as.post(creditUrl(t, id), { date });
  expect(rest.status, rest.text).toBe(201);
  expect(await legs(rest.body.journalEntryId)).toEqual({ "4060": 300, "2020": 15, "1040": -315 });
  for (const code of ["4060", "2020", "1040"]) expect(await glNet(t, code)).toBe(0);
  const end = await vat201(t);
  expect(Number(end.box1bDubaiVat)).toBe(0);
  expect(Number(end.box1bDubaiAmount)).toBe(0);
});

it("CN-4060: foreign-currency partial and final credits post without any FX gain or loss leg", async () => {
  const t = await newTenant();
  // USD 100.01 + 5% VAT at 3.6725; the odd cents leave rounding residue on the last credit.
  const id = await issueOn4060(t, 100.01, "USD", 3.6725);
  const partial = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(40.03)] });
  expect(partial.status, partial.text).toBe(201);
  const second = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(30.01)] });
  expect(second.status, second.text).toBe(201);
  const final = await t.as.post(creditUrl(t, id), { date });
  expect(final.status, final.text).toBe(201);

  for (const cn of [partial, second, final]) {
    const posted = await legs(cn.body.journalEntryId);
    // Only revenue, output VAT and receivable: no FX gain/loss account is touched.
    expect(Object.keys(posted).sort()).toEqual(["1040", "2020", "4060"]);
    expect(Math.abs(Math.round((posted["4060"] + posted["2020"] + posted["1040"]) * 100))).toBe(0);
  }
  for (const code of ["4060", "2020", "1040"]) expect(await glNet(t, code)).toBe(0);
  const v = await vat201(t);
  expect(Number(v.box1bDubaiVat)).toBe(0);
  expect(Number(v.box8TotalVat)).toBe(0);
});

it("CN-4060: after a foreign partial credit the credited output VAT leaves Box 1", async () => {
  const t = await newTenant();
  const id = await issueOn4060(t, 100.01, "USD", 3.6725);
  const before = await vat201(t);
  expect(Number(before.box1bDubaiVat)).toBe(18.36);
  const cn = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(40)] });
  expect(cn.status, cn.text).toBe(201);
  const posted = await legs(cn.body.journalEntryId);
  const after = await vat201(t);
  // Output VAT still reports in Box 1 and drops by exactly the VAT the credit posted to 2020.
  expect(Number(after.box1bDubaiVat)).toBe(Math.round((18.36 - posted["2020"]) * 100) / 100);
  expect(posted["2020"]).toBeGreaterThan(0);
});

// ─── Mixed invoice: one default-account line and one line on 4060 ──────────────────────────────

async function issueMixed(
  t: Tenant,
  mainPrice: number,
  otherPrice: number,
  currency = "AED",
  rate?: number
) {
  const acc = (await accountByCode(t, "4060")).id;
  const draft = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Mixed LLC",
    date,
    placeOfSupplyEmirate: "dubai",
    currency,
    ...(rate ? { exchangeRate: rate } : {}),
    lines: [stdLine(mainPrice), { ...stdLine(otherPrice), revenueAccountId: acc }],
  });
  expect(draft.status, draft.text).toBe(200);
  const issued = await t.as.patch(`/api/invoices/${draft.body.id}/status`, { status: "sent" });
  expect(issued.status, issued.text).toBe(200);
  return { id: draft.body.id as string, acc };
}

/** Net GL per revenue account (everything that is neither AR, VAT nor cash). */
async function revenueNets(t: Tenant): Promise<Record<string, number>> {
  const rows = await h.sql<{ code: string; net: number }>(
    `SELECT a.code, SUM(jl.debit - jl.credit)::float8 AS net
       FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
       JOIN journal_entries je ON je.id = jl.entry_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND a.code LIKE '4%' GROUP BY a.code`,
    [t.company.id]
  );
  return Object.fromEntries(rows.map((r) => [r.code, Math.round(r.net * 100) / 100]));
}

for (const [label, currency, rate] of [
  ["AED", "AED", undefined],
  ["USD", "USD", 3.6725],
] as const) {
  it(`CN-4060-MIX (${label}): crediting one line leaves the other line's revenue account untouched`, async () => {
    const t = await newTenant();
    const { id } = await issueMixed(t, 1000, 600, currency, rate);
    const start = await revenueNets(t);
    expect(start["4060"]).toBe(-600 * (rate ?? 1));
    const defaultCode = Object.keys(start).find((c) => c !== "4060")!;

    // Credit only the default-account line.
    const a = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(400)] });
    expect(a.status, a.text).toBe(201);
    const afterA = await revenueNets(t);
    expect(afterA["4060"]).toBe(start["4060"]);
    expect(afterA[defaultCode]).toBeCloseTo(start[defaultCode] + 400 * (rate ?? 1), 1);
    const legsA = await legs(a.body.journalEntryId);
    expect(legsA["4060"]).toBeUndefined();

    // Credit lines carry no income account, so the default-account line is drawn on first: the
    // rest of it goes back and 4060 is still untouched.
    const b = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(600)] });
    expect(b.status, b.text).toBe(201);
    const afterB = await revenueNets(t);
    expect(afterB[defaultCode]).toBeCloseTo(0, 2);
    expect(afterB["4060"]).toBe(start["4060"]);
    expect((await legs(b.body.journalEntryId))["4060"]).toBeUndefined();

    // Only now, with the default line consumed, does a credit draw on the 4060 line.
    const c = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(250)] });
    expect(c.status, c.text).toBe(201);
    const afterC = await revenueNets(t);
    expect(afterC[defaultCode]).toBeCloseTo(0, 2);
    expect(afterC["4060"]).toBeCloseTo(start["4060"] + 250 * (rate ?? 1), 1);

    // Full credit of the remainder nets every account to zero, with no FX leg.
    const rest = await t.as.post(creditUrl(t, id), { date });
    expect(rest.status, rest.text).toBe(201);
    const posted = await legs(rest.body.journalEntryId);
    expect(Object.keys(posted).sort()).toEqual(["1040", "2020", "4060"]);
    const end = await revenueNets(t);
    expect(end[defaultCode]).toBeCloseTo(0, 2);
    expect(end["4060"]).toBe(0);
    expect(await glNet(t, "2020")).toBe(0);
    expect(await glNet(t, "1040")).toBe(0);
    if (!rate) {
      const v = await vat201(t);
      expect(Number(v.box1bDubaiAmount)).toBe(0);
      expect(Number(v.box1bDubaiVat)).toBe(0);
      expect(Number(v.box4ZeroRatedAmount)).toBe(0);
    }
  });
}

it("CN-4060-MIX: Box 1 follows the credited line on a mixed AED invoice", async () => {
  const t = await newTenant();
  const { id } = await issueMixed(t, 1000, 600);
  const cn = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(400)] });
  expect(cn.status, cn.text).toBe(201);
  const v = await vat201(t);
  expect(Number(v.box1bDubaiAmount)).toBe(1200);
  expect(Number(v.box1bDubaiVat)).toBe(60);
  expect(Number(v.box4ZeroRatedAmount)).toBe(0);
});

it("CN-4060-MIX: a standard credit with a named cost centre on a shared 4060 leg finds its base", async () => {
  const t = await newTenant();
  const acc = (await accountByCode(t, "4060")).id;
  const cc = await t.as.post(`${base(t)}/cost-centers`, { code: "J1", name: "J1" });
  expect(cc.status, cc.text).toBeLessThan(300);
  const costCenterId = cc.body.id as string;
  const zero = {
    description: "Export",
    quantity: 1,
    unitPrice: 300,
    vatRate: 0,
    vatSupplyType: "zero_rated",
  };
  const draft = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Shared LLC",
    date,
    placeOfSupplyEmirate: "dubai",
    currency: "USD",
    exchangeRate: 3.6725,
    lines: [
      { ...stdLine(100.01), revenueAccountId: acc, costCenterId },
      { ...zero, revenueAccountId: acc, costCenterId },
    ],
  });
  expect(draft.status, draft.text).toBe(200);
  const issued = await t.as.patch(`/api/invoices/${draft.body.id}/status`, { status: "sent" });
  expect(issued.status, issued.text).toBe(200);
  const cn = await t.as.post(creditUrl(t, draft.body.id), {
    date,
    lines: [{ ...stdLine(40.03), costCenterId }],
  });
  expect(cn.status, cn.text).toBe(201);
  const posted = await legs(cn.body.journalEntryId);
  expect(posted["4060"]).toBeCloseTo(147.01, 2);
});
