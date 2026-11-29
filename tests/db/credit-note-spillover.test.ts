// CN-SPILL - an unnamed credit-note bucket draws on the revenue legs tier by tier (primary role,
// then altRoles, then shared roles) and spills to the next tier once the earlier one is used up,
// instead of failing with CREDIT_EXCEEDS_REMAINING while another tier could cover the rest. A
// bucket that names an income account never spills, and the supply-type caps still bound a
// standard credit to the standard-rated revenue on the invoice.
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

async function issue(
  t: Tenant,
  lines: unknown[],
  currency = "AED",
  rate?: number
): Promise<string> {
  const draft = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Spill LLC",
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

/** 4020 (default account) standard line plus a standard line overridden to 4060. */
async function issueMixed(t: Tenant, main: number, other: number, currency = "AED", rate?: number) {
  const a4060 = (await accountByCode(t, "4060")).id;
  const id = await issue(
    t,
    [stdLine(main), stdLine(other, { revenueAccountId: a4060 })],
    currency,
    rate
  );
  return { id, a4060, a4020: (await accountByCode(t, "4020")).id };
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

it("CN-SPILL (AED): an unnamed credit larger than the primary leg spills to 4060, VAT and Box 1 follow", async () => {
  const t = await newTenant();
  const { id } = await issueMixed(t, 1000, 600);
  const first = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(400)] });
  expect(first.status, first.text).toBe(201);
  expect(await legs(first.body.journalEntryId)).toEqual({ "4020": 400, "2020": 20, "1040": -420 });
  const before = await vat201(t);
  expect(Number(before.box1bDubaiAmount)).toBe(1200);

  // 700 > the 600 left on 4020; 4060 has 600 more.
  const cn = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(700)] });
  expect(cn.status, cn.text).toBe(201);
  expect(await legs(cn.body.journalEntryId)).toEqual({
    "4020": 600,
    "4060": 100,
    "2020": 35,
    "1040": -735,
  });
  const after = await vat201(t);
  expect(Number(after.box1bDubaiAmount)).toBe(500);
  expect(Number(after.box1bDubaiVat)).toBe(25);

  // Anything over what is left still fails.
  const over = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(501)] });
  expect(over.status, over.text).toBe(409);

  const rest = await t.as.post(creditUrl(t, id), { date });
  expect(rest.status, rest.text).toBe(201);
  expect(await legs(rest.body.journalEntryId)).toEqual({ "4060": 500, "2020": 25, "1040": -525 });
  for (const code of ["4020", "4060", "2020", "1040"]) expect(await glNet(t, code)).toBe(0);
  const end = await vat201(t);
  expect(Number(end.box1bDubaiAmount)).toBe(0);
  expect(Number(end.box1bDubaiVat)).toBe(0);
});

it("CN-SPILL (USD 3.6725): the spill balances to the fil with no FX line, then a final credit zeroes every account", async () => {
  const t = await newTenant();
  const { id } = await issueMixed(t, 1000, 600, "USD", 3.6725);
  const first = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(400)] });
  expect(first.status, first.text).toBe(201);
  const cn = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(700)] });
  expect(cn.status, cn.text).toBe(201);
  const posted = await legs(cn.body.journalEntryId);
  expect(Object.keys(posted).sort()).toEqual(["1040", "2020", "4020", "4060"]);
  expect(posted["4020"]).toBe(2203.5);
  expect(posted["4060"]).toBe(367.25);
  expect(
    Math.round((posted["4020"] + posted["4060"] + posted["2020"] + posted["1040"]) * 100)
  ).toBe(0);
  const rest = await t.as.post(creditUrl(t, id), { date });
  expect(rest.status, rest.text).toBe(201);
  expect(Object.keys(await legs(rest.body.journalEntryId)).sort()).toEqual([
    "1040",
    "2020",
    "4060",
  ]);
  for (const code of ["4020", "4060", "2020", "1040"]) expect(await glNet(t, code)).toBe(0);
  expect(await residue(t)).toEqual({});
});

it("CN-SPILL (USD odd cents): a spill with rounding residue still balances and zeroes at the end", async () => {
  const t = await newTenant();
  const { id } = await issueMixed(t, 100.01, 60.03, "USD", 3.6725);
  const first = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(40.03)] });
  expect(first.status, first.text).toBe(201);
  const cn = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(70.01)] });
  expect(cn.status, cn.text).toBe(201);
  const posted = await legs(cn.body.journalEntryId);
  expect(Object.keys(posted).sort()).toEqual(["1040", "2020", "4020", "4060"]);
  expect(
    Math.round((posted["4020"] + posted["4060"] + posted["2020"] + posted["1040"]) * 100)
  ).toBe(0);
  const rest = await t.as.post(creditUrl(t, id), { date });
  expect(rest.status, rest.text).toBe(201);
  for (const code of ["4020", "4060", "2020", "1040"]) expect(await glNet(t, code)).toBe(0);
  expect(await residue(t)).toEqual({});
});

it("CN-SPILL: a credit naming 4020 that exceeds 4020's remainder is refused, with no spill to 4060", async () => {
  const t = await newTenant();
  const { id, a4020 } = await issueMixed(t, 1000, 600);
  const first = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(400)] });
  expect(first.status, first.text).toBe(201);
  const named = await t.as.post(creditUrl(t, id), {
    date,
    lines: [stdLine(700, { revenueAccountId: a4020 })],
  });
  expect(named.status, named.text).toBe(409);
  expect(await glNet(t, "4060")).toBe(-600);
  // The same amount unnamed is accepted.
  const unnamed = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(700)] });
  expect(unnamed.status, unnamed.text).toBe(201);
});

it("CN-SPILL: a standard credit cannot spill into zero-rated revenue on a standard + zero-rated invoice", async () => {
  const t = await newTenant();
  const id = await issue(t, [stdLine(1000), zeroLine(300)]);
  const over = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(1100)] });
  expect(over.status, over.text).toBe(409);
  expect(await glNet(t, "4060")).toBe(-300);
  const ok = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(1000)] });
  expect(ok.status, ok.text).toBe(201);
  expect((await legs(ok.body.journalEntryId))["4060"]).toBeUndefined();
  expect(await glNet(t, "4060")).toBe(-300);
});

it("CN-SPILL: a standard credit that spills on a cost-centre leg stays within that centre", async () => {
  const t = await newTenant();
  const a4060 = (await accountByCode(t, "4060")).id;
  const mk = async (code: string) => {
    const cc = await t.as.post(`${base(t)}/cost-centers`, { code, name: code });
    expect(cc.status, cc.text).toBeLessThan(300);
    return cc.body.id as string;
  };
  const j1 = await mk("J1");
  const j2 = await mk("J2");
  const id = await issue(t, [
    stdLine(1000, { costCenterId: j1 }),
    stdLine(600, { revenueAccountId: a4060, costCenterId: j1 }),
    stdLine(500, { costCenterId: j2 }),
  ]);
  const first = await t.as.post(creditUrl(t, id), {
    date,
    lines: [stdLine(400, { costCenterId: j1 })],
  });
  expect(first.status, first.text).toBe(201);
  const cn = await t.as.post(creditUrl(t, id), {
    date,
    lines: [stdLine(700, { costCenterId: j1 })],
  });
  expect(cn.status, cn.text).toBe(201);
  const rows = await h.sql<{ code: string; cc: string | null; net: number }>(
    `SELECT a.code, jl.cost_center_id AS cc, SUM(jl.debit - jl.credit)::float8 AS net
       FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
      WHERE jl.entry_id = $1::uuid AND a.code LIKE '4%' GROUP BY a.code, jl.cost_center_id`,
    [cn.body.journalEntryId]
  );
  expect(rows.map((r) => [r.code, r.cc, r.net]).sort()).toEqual(
    [
      ["4020", j1, 600],
      ["4060", j1, 100],
    ].sort()
  );
  // J1 now has 500 left (on 4060); asking for more is refused.
  const over = await t.as.post(creditUrl(t, id), {
    date,
    lines: [stdLine(501, { costCenterId: j1 })],
  });
  expect(over.status, over.text).toBe(409);
});

it("CN-SPILL: line order does not matter for a named and an unnamed line that spills", async () => {
  for (const namedFirst of [false, true]) {
    const t = await newTenant();
    const { id, a4060 } = await issueMixed(t, 1000, 600);
    const first = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(400)] });
    expect(first.status, first.text).toBe(201);
    const lines = [stdLine(700), stdLine(200, { revenueAccountId: a4060 })];
    const cn = await t.as.post(creditUrl(t, id), {
      date,
      lines: namedFirst ? [...lines].reverse() : lines,
    });
    expect(cn.status, cn.text).toBe(201);
    // Named 200 reserves 4060; unnamed 700 takes 4020's 600 and spills 100 to 4060.
    expect(await legs(cn.body.journalEntryId)).toEqual({
      "4020": 600,
      "4060": 300,
      "2020": 45,
      "1040": -945,
    });
  }
});

it("CN-SPILL: the final credit (lines-mode dry run) accepts a named plus a spilling unnamed line in either order", async () => {
  for (const namedFirst of [false, true]) {
    const t = await newTenant();
    const { id, a4060 } = await issueMixed(t, 1000, 600);
    const first = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(400)] });
    expect(first.status, first.text).toBe(201);
    const lines = [stdLine(700), stdLine(500, { revenueAccountId: a4060 })];
    const cn = await t.as.post(creditUrl(t, id), {
      date,
      lines: namedFirst ? [...lines].reverse() : lines,
    });
    expect(cn.status, cn.text).toBe(201);
    for (const code of ["4020", "4060", "2020", "1040"]) expect(await glNet(t, code)).toBe(0);
  }
});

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

it("CN-SPILL: a standard credit at a cost centre never spills into zero-rated revenue at that centre", async () => {
  const t = await newTenant();
  const mk = async (code: string) => {
    const cc = await t.as.post(`${base(t)}/cost-centers`, { code, name: code });
    expect(cc.status, cc.text).toBeLessThan(300);
    return cc.body.id as string;
  };
  const cc1 = await mk("CC1");
  const cc2 = await mk("CC2");
  const id = await issue(t, [
    stdLine(1000, { costCenterId: cc1 }),
    stdLine(100, { costCenterId: cc2 }),
    zeroLine(400, { costCenterId: cc2 }),
  ]);
  const bad = await t.as.post(creditUrl(t, id), {
    date,
    lines: [stdLine(500, { costCenterId: cc2 })],
  });
  expect(bad.status, bad.text).toBe(409);
  const std = await t.as.post(creditUrl(t, id), {
    date,
    lines: [stdLine(100, { costCenterId: cc2 })],
  });
  expect(std.status, std.text).toBe(201);
  expect((await legs(std.body.journalEntryId))["4060"]).toBeUndefined();
  // The zero-rated export can still be credited on its own afterwards.
  const zr = await t.as.post(creditUrl(t, id), {
    date,
    lines: [zeroLine(400, { costCenterId: cc2 })],
  });
  expect(zr.status, zr.text).toBe(201);
  expect(await legs(zr.body.journalEntryId)).toEqual({ "4060": 400, "1040": -400 });
  const rest = await t.as.post(creditUrl(t, id), { date });
  expect(rest.status, rest.text).toBe(201);
  expect(await residue(t)).toEqual({});
});

it("CN-SPILL (USD): base residue on a leg with no USD left does not break a later spill", async () => {
  const t = await newTenant();
  const { id, a4060 } = await issueMixed(t, 0.1, 60.07, "USD", 3.6725);
  for (let i = 0; i < 2; i++) {
    const c = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(0.05)] });
    expect(c.status, c.text).toBe(201);
  }
  const spill = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(1)] });
  expect(spill.status, spill.text).toBe(201);
  const posted = await legs(spill.body.journalEntryId);
  expect(Object.keys(posted).sort()).toEqual(expect.not.arrayContaining(["7010", "7020"]));
  expect(Math.round(Object.values(posted).reduce((a, b) => a + b, 0) * 100)).toBe(0);
  const named = await t.as.post(creditUrl(t, id), {
    date,
    lines: [stdLine(1, { revenueAccountId: a4060 })],
  });
  expect(named.status, named.text).toBe(201);
  const rest = await t.as.post(creditUrl(t, id), { date });
  expect(rest.status, rest.text).toBe(201);
  expect(await residue(t)).toEqual({});
});
