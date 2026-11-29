// CN-SHARED - a standard credit that falls back to a shared reserved leg (4060 zero-rated, 4070
// exempt, ...) may only draw on the revenue of its own supply type that the leg carries. It never
// takes the zero-rated or exempt share of the leg, and each type is capped at its own share net of
// earlier credits of that type.
import { expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();
const date = "2026-01-20";
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const creditUrl = (t: Tenant, id: string) => `${base(t)}/invoices/${id}/credit-note`;

const newTenant = () =>
  h.createTenant({
    companyColumns: {
      emirate: "dubai",
      trn_vat_number: "100000000000013",
      vat_filing_frequency: "Quarterly",
      vat_period_start_month: 1,
    },
  });

const stdLine = (price: number, extra: Record<string, unknown> = {}) => ({
  description: "Services",
  quantity: 1,
  unitPrice: price,
  vatRate: 5,
  ...extra,
});
const zeroLine = (price: number, extra: Record<string, unknown> = {}) => ({
  description: "Export",
  quantity: 1,
  unitPrice: price,
  vatRate: 0,
  vatSupplyType: "zero_rated",
  ...extra,
});
const exemptLine = (price: number, extra: Record<string, unknown> = {}) => ({
  description: "Exempt",
  quantity: 1,
  unitPrice: price,
  vatRate: 0,
  vatSupplyType: "exempt",
  ...extra,
});

async function issue(t: Tenant, lines: unknown[], currency = "AED", rate?: number) {
  const draft = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Shared LLC",
    date,
    placeOfSupplyEmirate: "dubai",
    currency,
    ...(rate ? { exchangeRate: rate } : {}),
    lines,
  });
  expect(draft.status, draft.text).toBe(200);
  const issued = await t.as.patch(`/api/invoices/${draft.body.id}/status`, { status: "sent" });
  expect(issued.status, issued.text).toBe(200);
  return draft.body.id as string;
}

async function legs(entryId: string): Promise<Record<string, number>> {
  const rows = await h.sql<{ code: string; net: number }>(
    `SELECT a.code, SUM(jl.debit - jl.credit)::float8 AS net
       FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
      WHERE jl.entry_id = $1::uuid GROUP BY a.code`,
    [entryId]
  );
  return Object.fromEntries(rows.map((r) => [r.code, Math.round(r.net * 100) / 100]));
}

/** Per-account base and foreign nets over all posted entries; every value must be zero. */
async function residue(t: Tenant): Promise<Record<string, [number, number]>> {
  const rows = await h.sql<{ code: string; net: number; fnet: number }>(
    `SELECT a.code, SUM(jl.debit - jl.credit)::float8 AS net,
            SUM(COALESCE(jl.foreign_debit, 0) - COALESCE(jl.foreign_credit, 0))::float8 AS fnet
       FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
       JOIN journal_entries je ON je.id = jl.entry_id
      WHERE je.company_id = $1 AND je.status = 'posted' GROUP BY a.code`,
    [t.company.id]
  );
  return Object.fromEntries(
    rows
      .map((r) => [r.code, [Math.round(r.net * 100), Math.round(r.fnet * 100)]] as const)
      .filter(([, v]) => v[0] !== 0 || v[1] !== 0)
  );
}

/** Standard 100 on 4060 (GL override), zero-rated 200 (4060) and exempt 300 (4070). */
async function issueShared(t: Tenant, currency = "AED", rate?: number, scale = 1) {
  const a4060 = (await accountByCode(t, "4060")).id;
  const id = await issue(
    t,
    [
      stdLine(100 * scale, { revenueAccountId: a4060 }),
      zeroLine(200 * scale),
      exemptLine(300 * scale),
    ],
    currency,
    rate
  );
  return { id, a4060 };
}

it("CN-SHARED (AED): an unnamed standard credit posts only on the leg's standard share, then the rest credit out in full", async () => {
  const t = await newTenant();
  const { id } = await issueShared(t);
  const std = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(40)] });
  expect(std.status, std.text).toBe(201);
  expect(await legs(std.body.journalEntryId)).toEqual({ "4060": 40, "2020": 2, "1040": -42 });

  // 61 is more than the 60 of standard revenue left; the zero-rated and exempt shares are not for it.
  const over = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(61)] });
  expect(over.status, over.text).toBe(409);

  const zero = await t.as.post(creditUrl(t, id), { date, lines: [zeroLine(200)] });
  expect(zero.status, zero.text).toBe(201);
  expect(await legs(zero.body.journalEntryId)).toEqual({ "4060": 200, "1040": -200 });
  const exempt = await t.as.post(creditUrl(t, id), { date, lines: [exemptLine(300)] });
  expect(exempt.status, exempt.text).toBe(201);
  expect(await legs(exempt.body.journalEntryId)).toEqual({ "4070": 300, "1040": -300 });

  const rest = await t.as.post(creditUrl(t, id), { date });
  expect(rest.status, rest.text).toBe(201);
  expect(await legs(rest.body.journalEntryId)).toEqual({ "4060": 60, "2020": 3, "1040": -63 });
  expect(await residue(t)).toEqual({});
});

it("CN-SHARED (AED): standard and zero-rated on 4060 are each capped at their own share", async () => {
  const t = await newTenant();
  const { id } = await issueShared(t);
  // Zero-rated first: only 200 of zero-rated exists, so 201 is refused even though 4060 holds 300.
  const tooMuch = await t.as.post(creditUrl(t, id), { date, lines: [zeroLine(201)] });
  expect(tooMuch.status, tooMuch.text).toBe(409);
  const zero = await t.as.post(creditUrl(t, id), { date, lines: [zeroLine(150)] });
  expect(zero.status, zero.text).toBe(201);
  // 4060 has 150 left (100 standard, 50 zero-rated). Standard may take 100, not 101.
  const stdOver = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(101)] });
  expect(stdOver.status, stdOver.text).toBe(409);
  const std = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(100)] });
  expect(std.status, std.text).toBe(201);
  expect(await legs(std.body.journalEntryId)).toEqual({ "4060": 100, "2020": 5, "1040": -105 });
  // What is left on 4060 is the zero-rated 50.
  const zeroRest = await t.as.post(creditUrl(t, id), { date, lines: [zeroLine(50)] });
  expect(zeroRest.status, zeroRest.text).toBe(201);
  expect(await legs(zeroRest.body.journalEntryId)).toEqual({ "4060": 50, "1040": -50 });
  const rest = await t.as.post(creditUrl(t, id), { date });
  expect(rest.status, rest.text).toBe(201);
  expect(await legs(rest.body.journalEntryId)).toEqual({ "4070": 300, "1040": -300 });
  expect(await residue(t)).toEqual({});
});

it("CN-SHARED (AED): a standard credit made after a zero-rated credit still draws only the standard share", async () => {
  const t = await newTenant();
  const { id } = await issueShared(t);
  const zero = await t.as.post(creditUrl(t, id), { date, lines: [zeroLine(120)] });
  expect(zero.status, zero.text).toBe(201);
  const std = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(100)] });
  expect(std.status, std.text).toBe(201);
  expect(await legs(std.body.journalEntryId)).toEqual({ "4060": 100, "2020": 5, "1040": -105 });
  const rest = await t.as.post(creditUrl(t, id), { date });
  expect(rest.status, rest.text).toBe(201);
  expect(await residue(t)).toEqual({});
});

it("CN-SHARED (USD 3.6725): no FX line, the standard credit stays on its share and everything zeroes to the fil", async () => {
  const t = await newTenant();
  const { id } = await issueShared(t, "USD", 3.6725);
  const std = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(40)] });
  expect(std.status, std.text).toBe(201);
  const posted = await legs(std.body.journalEntryId);
  expect(Object.keys(posted).sort()).toEqual(["1040", "2020", "4060"]);
  expect(posted["4060"]).toBe(146.9);
  const over = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(61)] });
  expect(over.status, over.text).toBe(409);
  const zero = await t.as.post(creditUrl(t, id), { date, lines: [zeroLine(200)] });
  expect(zero.status, zero.text).toBe(201);
  expect(await legs(zero.body.journalEntryId)).toEqual({ "4060": 734.5, "1040": -734.5 });
  const exempt = await t.as.post(creditUrl(t, id), { date, lines: [exemptLine(300)] });
  expect(exempt.status, exempt.text).toBe(201);
  const rest = await t.as.post(creditUrl(t, id), { date });
  expect(rest.status, rest.text).toBe(201);
  expect(Object.keys(await legs(rest.body.journalEntryId)).sort()).toEqual([
    "1040",
    "2020",
    "4060",
  ]);
  expect(await residue(t)).toEqual({});
});

it("CN-SHARED (order): an own-type line and a standard line in one note post the same in either order", async () => {
  const results: Array<Record<string, number>> = [];
  for (const zeroFirst of [true, false]) {
    const t = await newTenant();
    const { id } = await issueShared(t);
    const lines = [zeroLine(200), stdLine(100)];
    const cn = await t.as.post(creditUrl(t, id), {
      date,
      lines: zeroFirst ? lines : [...lines].reverse(),
    });
    expect(cn.status, cn.text).toBe(201);
    results.push(await legs(cn.body.journalEntryId));
    const rest = await t.as.post(creditUrl(t, id), { date });
    expect(rest.status, rest.text).toBe(201);
    expect(await residue(t)).toEqual({});
  }
  expect(results[0]).toEqual(results[1]);
  expect(results[0]).toEqual({ "4060": 300, "2020": 5, "1040": -305 });
});

it("CN-SHARED (order): a partial zero-rated line before a standard line in one note is accepted", async () => {
  const t = await newTenant();
  const { id } = await issueShared(t);
  const cn = await t.as.post(creditUrl(t, id), { date, lines: [zeroLine(50), stdLine(100)] });
  expect(cn.status, cn.text).toBe(201);
  expect(await legs(cn.body.journalEntryId)).toEqual({ "4060": 150, "2020": 5, "1040": -155 });
});

for (const rate of [3.6725, 3.67301]) {
  it(`CN-SHARED (USD ${rate} rounding): small zero-rated credits do not hold back the standard share`, async () => {
    const t = await newTenant();
    const a4060 = (await accountByCode(t, "4060")).id;
    const id = await issue(
      t,
      [stdLine(100, { revenueAccountId: a4060 }), zeroLine(1)],
      "USD",
      rate
    );
    for (let i = 0; i < 5; i++) {
      const c = await t.as.post(creditUrl(t, id), { date, lines: [zeroLine(0.01)] });
      expect(c.status, c.text).toBe(201);
    }
    const std = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(100)] });
    expect(std.status, std.text).toBe(201);
    const posted = await legs(std.body.journalEntryId);
    expect(Object.keys(posted).sort()).toEqual(["1040", "2020", "4060"]);
    expect(Math.round(Object.values(posted).reduce((a, b) => a + b, 0) * 100)).toBe(0);
    const rest = await t.as.post(creditUrl(t, id), { date });
    expect(rest.status, rest.text).toBe(201);
    expect(await residue(t)).toEqual({});
  });
}
