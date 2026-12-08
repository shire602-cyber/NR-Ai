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

// ── cost centres: order independence and exact base ────────────────────────

const oosLine = (price: number, extra: Record<string, unknown> = {}) => ({
  description: "Out of scope",
  quantity: 1,
  unitPrice: price,
  vatRate: 0,
  vatSupplyType: "out_of_scope",
  ...extra,
});

async function centres(t: Tenant): Promise<{ A: string; B: string; name: Map<string, string> }> {
  const ids: string[] = [];
  for (const code of ["CA", "CB"]) {
    const cc = await t.as.post(`${base(t)}/cost-centers`, { code, name: code });
    expect(cc.status, cc.text).toBeLessThan(300);
    ids.push(cc.body.id as string);
  }
  return {
    A: ids[0],
    B: ids[1],
    name: new Map([
      [ids[0], "A"],
      [ids[1], "B"],
    ]),
  };
}

/** Debits of a credit's entry by account code and cost centre, in fils (base). */
async function legsCc(entryId: string, name: Map<string, string>): Promise<Record<string, number>> {
  const rows = await h.sql<{ code: string; cc: string | null; net: number }>(
    `SELECT a.code, jl.cost_center_id AS cc, SUM(jl.debit - jl.credit)::float8 AS net
       FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
      WHERE jl.entry_id = $1::uuid AND a.code LIKE '4%' GROUP BY a.code, jl.cost_center_id`,
    [entryId]
  );
  return Object.fromEntries(
    rows.map((r) => [`${r.code}@${r.cc ? name.get(r.cc) : "-"}`, Math.round(r.net * 100)])
  );
}

/** Issue std 100 on 4060 at A, zero-rated at A and at B; post one note in the given line order. */
async function ccOrderCase(
  zrA: number,
  zrB: number,
  lines: (c: { A: string; B: string }) => Array<Record<string, unknown>>,
  currency = "AED",
  rate?: number,
  stdPrice = 100
) {
  const t = await newTenant();
  const c = await centres(t);
  const a4060 = (await accountByCode(t, "4060")).id;
  const id = await issue(
    t,
    [
      stdLine(stdPrice, { revenueAccountId: a4060, costCenterId: c.A }),
      zeroLine(zrA, { costCenterId: c.A }),
      zeroLine(zrB, { costCenterId: c.B }),
    ],
    currency,
    rate
  );
  return { t, c, id };
}

for (const [zr, std] of [
  [60, 100],
  [110, 99],
]) {
  it(`CN-SHARED (order, cost centres): [zero-rated ${zr}, standard ${std}] with no centre posts the same in either order`, async () => {
    const out: Array<Record<string, number>> = [];
    for (const zrFirst of [true, false]) {
      const { t, c, id } = await ccOrderCase(10, 100, () => []);
      const lines = [zeroLine(zr), stdLine(std)];
      const cn = await t.as.post(creditUrl(t, id), {
        date,
        lines: zrFirst ? lines : [...lines].reverse(),
      });
      expect(cn.status, cn.text).toBe(201);
      out.push(await legsCc(cn.body.journalEntryId, c.name));
      const rest = await t.as.post(creditUrl(t, id), { date });
      expect(rest.status, rest.text).toBe(201);
      expect(await residue(t)).toEqual({});
    }
    expect(out[0]).toEqual(out[1]);
  });
}

it("CN-SHARED (order, cost centres): the split over centres is identical in either order", async () => {
  const out: Array<Record<string, number>> = [];
  for (const zrFirst of [true, false]) {
    const { t, c, id } = await ccOrderCase(100, 100, () => []);
    const lines = [zeroLine(100), stdLine(100)];
    const cn = await t.as.post(creditUrl(t, id), {
      date,
      lines: zrFirst ? lines : [...lines].reverse(),
    });
    expect(cn.status, cn.text).toBe(201);
    out.push(await legsCc(cn.body.journalEntryId, c.name));
  }
  expect(out[0]).toEqual(out[1]);
  // The standard share (100) stays at centre A; the zero-rated 100 follows its own capacity.
  expect(out[0]["4060@A"]).toBe(15000);
  expect(out[0]["4060@B"]).toBe(5000);
});

it("CN-SHARED (order, USD 0.2723): a no-centre zero-rated line never takes the standard-only leg", async () => {
  const out: Array<Record<string, number>> = [];
  for (const zrFirst of [true, false]) {
    const t = await newTenant();
    const c = await centres(t);
    const a4060 = (await accountByCode(t, "4060")).id;
    const id = await issue(
      t,
      [
        oosLine(754.54, { costCenterId: c.B }),
        zeroLine(426.85),
        stdLine(231.25, { revenueAccountId: a4060, costCenterId: c.B }),
      ],
      "USD",
      0.2723
    );
    const lines = [zeroLine(426.85), stdLine(231.25)];
    const cn = await t.as.post(creditUrl(t, id), {
      date,
      lines: zrFirst ? lines : [...lines].reverse(),
    });
    expect(cn.status, cn.text).toBe(201);
    out.push(await legsCc(cn.body.journalEntryId, c.name));
    const rest = await t.as.post(creditUrl(t, id), { date });
    expect(rest.status, rest.text).toBe(201);
    expect(await residue(t)).toEqual({});
  }
  expect(out[0]).toEqual(out[1]);
  expect(out[0]["4035@B"]).toBeUndefined();
});

for (const rate of [3.6725, 3.67301]) {
  it(`CN-SHARED (USD ${rate}, cost centres): a two-centre zero-rated credit, then a full standard credit at the centre that got the rounding fil`, async () => {
    const t = await newTenant();
    const c = await centres(t);
    const a4060 = (await accountByCode(t, "4060")).id;
    const id = await issue(
      t,
      [
        stdLine(100, { revenueAccountId: a4060, costCenterId: c.A }),
        zeroLine(1, { costCenterId: c.A }),
        zeroLine(1, { costCenterId: c.B }),
      ],
      "USD",
      rate
    );
    const zr = await t.as.post(creditUrl(t, id), {
      date,
      lines: [zeroLine(0.02, { costCenterId: c.A }), zeroLine(0.02, { costCenterId: c.B })],
    });
    expect(zr.status, zr.text).toBe(201);
    const std = await t.as.post(creditUrl(t, id), {
      date,
      lines: [stdLine(100, { costCenterId: c.A })],
    });
    expect(std.status, std.text).toBe(201);
    const posted = await legs(std.body.journalEntryId);
    expect(Object.keys(posted).sort()).toEqual(["1040", "2020", "4060"]);
    expect(Math.round(Object.values(posted).reduce((a, b) => a + b, 0) * 100)).toBe(0);
    const unnamed = await t.as.post(creditUrl(t, id), { date });
    expect(unnamed.status, unnamed.text).toBe(201);
    expect(await residue(t)).toEqual({});
  });
}

// ── T-047: documented limitation, multi-leg mixed credit note ──────────────
//
// `ownTypeReserves` rebuilds the own-type reserve per leg from stored lines. When a mixed credit
// note has an own-type line with no cost centre on an invoice that carries that type on several
// cost-centre legs, the no-centre amount is split over the legs and the reserve of one leg can stay
// overstated. Only the cost-centre split inside one account can drift (a later credit may be
// accepted on a leg with less left, or a standard credit refused at A); the account, the VAT leg
// and the per-supply-type totals stay right. This test pins what must hold regardless. It does not
// assert the drifting split as correct: a future fix for T-047 should tighten the per-centre
// expectations below consciously.
it("CN-SHARED (T-047 limitation): a mixed no-centre credit on a multi-leg invoice never lands on another account and the final credit clears", async () => {
  const t = await newTenant();
  const c = await centres(t);
  const a4060 = (await accountByCode(t, "4060")).id;
  const id = await issue(t, [
    stdLine(100, { revenueAccountId: a4060, costCenterId: c.A }),
    zeroLine(100, { costCenterId: c.A }),
    zeroLine(100, { costCenterId: c.B }),
    exemptLine(50, { costCenterId: c.B }),
  ]);
  const before = await vat201(t);
  expect(Number(before.box1bDubaiVat)).toBe(5);

  const entries: string[] = [];
  // CN1: no-centre zero-rated 100 plus a standard 10 (the shape that triggers the limitation).
  const cn1 = await t.as.post(creditUrl(t, id), { date, lines: [zeroLine(100), stdLine(10)] });
  expect(cn1.status, cn1.text).toBe(201);
  entries.push(cn1.body.journalEntryId);
  // CN2: zero-rated 100 at A. Accepted today although only 50 zero-rated is left there (current
  // behaviour, T-047); the account still has exactly 100 zero-rated left, so it is not over-credited.
  const cn2 = await t.as.post(creditUrl(t, id), {
    date,
    lines: [zeroLine(100, { costCenterId: c.A })],
  });
  expect(cn2.status, cn2.text).toBe(201);
  entries.push(cn2.body.journalEntryId);
  // The standard credit at A may be refused or accepted depending on the drift; not asserted.

  // Final credit with no lines: must return 201 and clear everything that is left.
  const rest = await t.as.post(creditUrl(t, id), { date });
  expect(rest.status, rest.text).toBe(201);
  entries.push(rest.body.journalEntryId);

  // (a) per account and per cost centre: only the invoice's own accounts and centres are debited.
  const total: Record<string, number> = {};
  for (const e of entries) {
    for (const [k, v] of Object.entries(await legsCc(e, c.name))) total[k] = (total[k] ?? 0) + v;
  }
  expect(Object.keys(total).every((k) => /^(4060|4070)@(A|B)$/.test(k))).toBe(true);
  // Per account the credits add up to exactly the invoice: 4060 = 100 + 100 + 100, 4070 = 50.
  const sumOf = (code: string) =>
    Object.entries(total)
      .filter(([k]) => k.startsWith(`${code}@`))
      .reduce((a, [, v]) => a + v, 0);
  expect(sumOf("4060")).toBe(30000);
  expect(sumOf("4070")).toBe(5000);
  // The exempt share sits on one leg only and is never touched by the zero-rated or standard credits.
  expect(total["4070@B"]).toBe(5000);
  for (const e of [cn1.body.journalEntryId, cn2.body.journalEntryId]) {
    expect(Object.keys(await legsCc(e, c.name)).some((k) => k.startsWith("4070"))).toBe(false);
  }
  expect(await residue(t)).toEqual({});

  // (c) the VAT leg and the VAT 201 boxes are unaffected by the split.
  expect((await legs(cn1.body.journalEntryId))["2020"]).toBe(0.5);
  expect((await legs(cn2.body.journalEntryId))["2020"]).toBeUndefined();
  const restLegs = await legs(rest.body.journalEntryId);
  expect(restLegs["2020"]).toBe(4.5);
  const end = await vat201(t);
  expect(Number(end.box1bDubaiVat)).toBe(0);
  expect(Number(end.box1bDubaiAmount)).toBe(0);
  expect(Number(end.box4ZeroRatedAmount)).toBe(0);
});

async function vat201(t: Tenant) {
  const res = await t.as.post(`${base(t)}/vat-returns/generate`, {
    periodStart: "2026-01-01",
    periodEnd: "2026-03-31",
  });
  expect(res.status, res.text).toBe(201);
  return res.body;
}
