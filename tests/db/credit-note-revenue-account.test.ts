// CN-ACCT - a credit-note line may name the income account of the invoice line it credits. On a
// mixed invoice (one standard line on 4020, one standard line overridden to 4060) the credit then
// draws on the named account only. A name the invoice never posted to is refused, never rerouted.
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

const stdLine = (price: number, revenueAccountId?: string) => ({
  description: "Services",
  quantity: 1,
  unitPrice: price,
  vatRate: 5,
  ...(revenueAccountId ? { revenueAccountId } : {}),
});

/** default-account (4020, service) line of `main` plus a 4060-overridden line of `other`. */
async function issueMixed(t: Tenant, main: number, other: number, currency = "AED", rate?: number) {
  const a4060 = (await accountByCode(t, "4060")).id;
  const draft = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Mixed LLC",
    date,
    placeOfSupplyEmirate: "dubai",
    currency,
    ...(rate ? { exchangeRate: rate } : {}),
    lines: [stdLine(main), stdLine(other, a4060)],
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

async function vat201(t: Tenant) {
  const res = await t.as.post(`${base(t)}/vat-returns/generate`, {
    periodStart: "2026-01-01",
    periodEnd: "2026-03-31",
  });
  expect(res.status, res.text).toBe(201);
  return res.body;
}

it("CN-ACCT: a credit naming 4060 draws only on 4060 and lowers Box 1 by the credit and its VAT", async () => {
  const t = await newTenant();
  const id = await issueMixed(t, 1000, 600);
  const before = await vat201(t);
  expect(Number(before.box1bDubaiAmount)).toBe(1600);
  expect(Number(before.box1bDubaiVat)).toBe(80);

  const a4060 = (await accountByCode(t, "4060")).id;
  const cn = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(200, a4060)] });
  expect(cn.status, cn.text).toBe(201);
  expect(await legs(cn.body.journalEntryId)).toEqual({ "4060": 200, "2020": 10, "1040": -210 });

  const after = await vat201(t);
  expect(Number(after.box1bDubaiAmount)).toBe(1400);
  expect(Number(after.box1bDubaiVat)).toBe(70);
});

it("CN-ACCT: a credit naming 4020 draws on 4020 and leaves 4060 alone", async () => {
  const t = await newTenant();
  const id = await issueMixed(t, 1000, 600);
  const a4020 = (await accountByCode(t, "4020")).id;
  const cn = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(300, a4020)] });
  expect(cn.status, cn.text).toBe(201);
  expect(await legs(cn.body.journalEntryId)).toEqual({ "4020": 300, "2020": 15, "1040": -315 });
});

it("CN-ACCT: the named account cannot be overdrawn and is never rerouted to its sibling", async () => {
  const t = await newTenant();
  const id = await issueMixed(t, 1000, 600);
  const a4060 = (await accountByCode(t, "4060")).id;
  const over = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(700, a4060)] });
  expect(over.status, over.text).toBe(409);
});

it("CN-ACCT: a credit naming an income account the invoice never posted to is refused", async () => {
  const t = await newTenant();
  const id = await issueMixed(t, 1000, 600);
  const a4010 = (await accountByCode(t, "4010")).id;
  const cn = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(100, a4010)] });
  expect(cn.status, cn.text).toBe(422);
  expect(cn.body.code).toBe("CREDIT_LINE_NOT_ON_INVOICE");
  const [{ n }] = await h.sql<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM invoices WHERE original_invoice_id = $1::uuid`,
    [id]
  );
  expect(n).toBe(0);
});

it("CN-ACCT: another tenant's account is a 404 and a non-income account is refused", async () => {
  const t = await newTenant();
  const other = await h.createSecondTenant({
    companyColumns: { emirate: "dubai", trn_vat_number: "100000000000021" },
  });
  const id = await issueMixed(t, 1000, 600);
  const foreign = (await accountByCode(other, "4060")).id;
  const cn = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(100, foreign)] });
  expect(cn.status, cn.text).toBe(404);

  const asset = (await accountByCode(t, "1040")).id;
  const bad = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(100, asset)] });
  expect(bad.status, bad.text).toBe(422);
});

it("CN-ACCT: a USD credit naming 4060 balances at a non-trivial rate with no FX leg", async () => {
  const t = await newTenant();
  const id = await issueMixed(t, 100.01, 60.07, "USD", 3.6725);
  const a4060 = (await accountByCode(t, "4060")).id;
  const cn = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(40.03, a4060)] });
  expect(cn.status, cn.text).toBe(201);
  const posted = await legs(cn.body.journalEntryId);
  expect(Object.keys(posted).sort()).toEqual(["1040", "2020", "4060"]);
  expect(Math.abs(Math.round((posted["4060"] + posted["2020"] + posted["1040"]) * 100))).toBe(0);
  expect(posted["4060"]).toBe(Math.round(40.03 * 3.6725 * 100) / 100);
});

it("CN-ACCT: a credit with no account behaves as before (the default account first)", async () => {
  const t = await newTenant();
  const id = await issueMixed(t, 1000, 600);
  const cn = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(200)] });
  expect(cn.status, cn.text).toBe(201);
  expect(await legs(cn.body.journalEntryId)).toEqual({ "4020": 200, "2020": 10, "1040": -210 });
});

// ─── Exact-remaining (final) credits ───────────────────────────────────────────────────────────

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

const creditRows = async (id: string) =>
  (
    await h.sql<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM invoices WHERE original_invoice_id = $1::uuid`,
      [id]
    )
  )[0].n;

it("CN-ACCT: a final credit naming an account the invoice never posted to is refused, nothing stored", async () => {
  const t = await newTenant();
  const id = await issueMixed(t, 1000, 600); // total 1,680
  const a4010 = (await accountByCode(t, "4010")).id;
  const a4060 = (await accountByCode(t, "4060")).id;
  const wrong = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(1600, a4010)] });
  expect(wrong.status, wrong.text).toBe(422);
  expect(wrong.body.code).toBe("CREDIT_LINE_NOT_ON_INVOICE");
  const over = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(1600, a4060)] });
  expect(over.status, over.text).toBe(409);
  expect(await creditRows(id)).toBe(0);
});

it("CN-ACCT: named lines that sum to exactly the remaining balance post the full mirror and zero every account", async () => {
  const t = await newTenant();
  const id = await issueMixed(t, 1000, 600);
  const a4020 = (await accountByCode(t, "4020")).id;
  const a4060 = (await accountByCode(t, "4060")).id;
  const cn = await t.as.post(creditUrl(t, id), {
    date,
    lines: [stdLine(1000, a4020), stdLine(600, a4060)],
  });
  expect(cn.status, cn.text).toBe(201);
  expect(await legs(cn.body.journalEntryId)).toEqual({
    "4020": 1000,
    "4060": 600,
    "2020": 80,
    "1040": -1680,
  });
  for (const code of ["4020", "4060", "2020", "1040"]) expect(await glNet(t, code)).toBe(0);
});

it("CN-ACCT: a USD final credit with named lines zeroes every account with no FX leg", async () => {
  const t = await newTenant();
  const id = await issueMixed(t, 100.01, 60.07, "USD", 3.6725);
  const a4020 = (await accountByCode(t, "4020")).id;
  const a4060 = (await accountByCode(t, "4060")).id;
  const first = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(40.03, a4060)] });
  expect(first.status, first.text).toBe(201);
  const final = await t.as.post(creditUrl(t, id), {
    date,
    lines: [stdLine(100.01, a4020), stdLine(20.04, a4060)],
  });
  expect(final.status, final.text).toBe(201);
  expect(Object.keys(await legs(final.body.journalEntryId)).sort()).toEqual([
    "1040",
    "2020",
    "4020",
    "4060",
  ]);
  for (const code of ["4020", "4060", "2020", "1040"]) expect(await glNet(t, code)).toBe(0);
});

it("CN-ACCT: a USD final credit naming the wrong account is refused", async () => {
  const t = await newTenant();
  const id = await issueMixed(t, 100.01, 60.07, "USD", 3.6725);
  const a4010 = (await accountByCode(t, "4010")).id;
  const cn = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(160.08, a4010)] });
  expect(cn.status, cn.text).toBe(422);
  expect(await creditRows(id)).toBe(0);
});

// ─── Line order does not matter ────────────────────────────────────────────────────────────────

async function issueDefaultPlus4010(t: Tenant) {
  const a4010 = (await accountByCode(t, "4010")).id;
  const draft = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Order LLC",
    date,
    placeOfSupplyEmirate: "dubai",
    lines: [stdLine(1000), stdLine(500, a4010)],
  });
  expect(draft.status, draft.text).toBe(200);
  const issued = await t.as.patch(`/api/invoices/${draft.body.id}/status`, { status: "sent" });
  expect(issued.status, issued.text).toBe(200);
  return { id: draft.body.id as string, a4010 };
}

it("CN-ACCT: a named line is honoured whether it comes before or after an unnamed one", async () => {
  for (const namedFirst of [false, true]) {
    const t = await newTenant();
    const { id, a4010 } = await issueDefaultPlus4010(t);
    const lines = [stdLine(300), stdLine(450, a4010)];
    const cn = await t.as.post(creditUrl(t, id), {
      date,
      lines: namedFirst ? lines.reverse() : lines,
    });
    expect(cn.status, cn.text).toBe(201);
    // The named 450 reserves 4010 first; the unnamed 300 then spreads over what is left of the
    // standard-rated legs by weight (4020 1,000 : 4010 50), the same in either line order.
    expect(await legs(cn.body.journalEntryId)).toEqual({
      "4010": 464.29,
      "4020": 285.71,
      "2020": 37.5,
      "1040": -787.5,
    });
  }
});

// ─── Standalone credit-note route, rollback, supply types ──────────────────────────────────────

it("CN-ACCT: the standalone draft-then-issue route honours the named account", async () => {
  const t = await newTenant();
  const id = await issueMixed(t, 1000, 600);
  const a4060 = (await accountByCode(t, "4060")).id;
  const draft = await t.as.post(`${base(t)}/credit-notes`, {
    invoiceId: id,
    date,
    lines: [stdLine(200, a4060)],
  });
  expect(draft.status, draft.text).toBe(201);
  const issued = await t.as.post(`/api/credit-notes/${draft.body.id}/issue`, {});
  expect(issued.status, issued.text).toBe(200);
  expect(await legs(issued.body.journalEntryId)).toEqual({ "4060": 200, "2020": 10, "1040": -210 });
});

it("CN-ACCT: refusals (404, 409, 422) leave no credit note and use no credit-note number", async () => {
  const control = await newTenant();
  const cid = await issueMixed(control, 1000, 600);
  const c4060 = (await accountByCode(control, "4060")).id;
  const ok = await control.as.post(creditUrl(control, cid), {
    date,
    lines: [stdLine(100, c4060)],
  });
  expect(ok.status, ok.text).toBe(201);

  const t = await newTenant();
  const other = await h.createSecondTenant({
    companyColumns: { emirate: "dubai", trn_vat_number: "100000000000021" },
  });
  const id = await issueMixed(t, 1000, 600);
  const a4060 = (await accountByCode(t, "4060")).id;
  const a4010 = (await accountByCode(t, "4010")).id;
  const foreign = (await accountByCode(other, "4060")).id;
  const r404 = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(100, foreign)] });
  const r409 = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(700, a4060)] });
  const r422 = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(100, a4010)] });
  expect([r404.status, r409.status, r422.status]).toEqual([404, 409, 422]);
  expect(await creditRows(id)).toBe(0);
  const good = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(100, a4060)] });
  expect(good.status, good.text).toBe(201);
  expect(good.body.number).toBe(ok.body.number);
});

it("CN-ACCT: a zero-rated line that names an account stores no account and posts to its own", async () => {
  const t = await newTenant();
  const draft = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Zero LLC",
    date,
    placeOfSupplyEmirate: "dubai",
    lines: [stdLine(1000), { ...stdLine(400), vatRate: 0, vatSupplyType: "zero_rated" }],
  });
  expect(draft.status, draft.text).toBe(200);
  const issued = await t.as.patch(`/api/invoices/${draft.body.id}/status`, { status: "sent" });
  expect(issued.status, issued.text).toBe(200);
  const a4020 = (await accountByCode(t, "4020")).id;
  const cn = await t.as.post(creditUrl(t, draft.body.id), {
    date,
    lines: [{ ...stdLine(100, a4020), vatRate: 0, vatSupplyType: "zero_rated" }],
  });
  expect(cn.status, cn.text).toBe(201);
  expect(Object.keys(await legs(cn.body.journalEntryId))).not.toContain("4020");
  const [row] = await h.sql<{ revenue_account_id: string | null }>(
    `SELECT revenue_account_id FROM invoice_lines WHERE invoice_id = $1::uuid`,
    [cn.body.id]
  );
  expect(row.revenue_account_id).toBeNull();
});

// ─── VAT 201 placement (pins current behaviour) ────────────────────────────────────────────────

it("CN-ACCT: VAT 201 after an AED credit naming 4060 keeps the net in Box 1b", async () => {
  const t = await newTenant();
  const a4060 = (await accountByCode(t, "4060")).id;
  const id = await issueMixed(t, 1000, 600);
  await t.as.post(creditUrl(t, id), { date, lines: [stdLine(200, a4060)] });
  const aed = await vat201(t);
  expect(Number(aed.box4ZeroRatedAmount)).toBe(0);
  expect(Number(aed.box1bDubaiAmount)).toBe(1400);
  expect(Number(aed.box1bDubaiVat)).toBe(70);
});

async function usdCreditOn4060() {
  const u = await newTenant();
  const a4060 = (await accountByCode(u, "4060")).id;
  const id = await issueMixed(u, 100, 100, "USD", 3.6725);
  const before = await vat201(u);
  const cn = await u.as.post(creditUrl(u, id), { date, lines: [stdLine(40, a4060)] });
  expect(cn.status, cn.text).toBe(201);
  return { before, after: await vat201(u), posted: await legs(cn.body.journalEntryId) };
}

it("CN-ACCT: a USD credit naming 4060 posts to 4060 and lowers Box 1b VAT by the credited VAT", async () => {
  const { before, after, posted } = await usdCreditOn4060();
  expect(Object.keys(posted).sort()).toEqual(["1040", "2020", "4060"]);
  expect(posted["4060"]).toBe(146.9);
  expect(Math.round((Number(before.box1bDubaiVat) - Number(after.box1bDubaiVat)) * 100) / 100).toBe(
    posted["2020"]
  );
});

// Known vat-engine defect, owned by another loop (server/tax/vat-engine.ts is not touched here):
// in a foreign currency the engine classifies a credit by the posted account code, so the net of a
// standard-rated line posted to 4060 lands in Box 4 (zero-rated) instead of Box 1b. This states
// the correct figures and is expected to fail until the engine is fixed; then drop `.fails`.
it.fails(
  "CN-ACCT: a USD credit naming 4060 keeps the standard-rated net in Box 1b, Box 4 stays 0",
  async () => {
    const { before, after } = await usdCreditOn4060();
    expect(Number(before.box1bDubaiAmount)).toBe(734.5);
    expect(Number(before.box4ZeroRatedAmount)).toBe(0);
    expect(Number(after.box1bDubaiAmount)).toBe(587.6);
    expect(Number(after.box1bDubaiVat)).toBe(29.38);
    expect(Number(after.box4ZeroRatedAmount)).toBe(0);
  }
);

// ─── Final credit: the stated split must fit as a lines credit would ───────────────────────────

it("CN-ACCT: a final credit whose named line overdraws its account is refused, nothing stored", async () => {
  const control = await newTenant();
  const cid = await issueMixed(control, 1000, 600);
  const c4060 = (await accountByCode(control, "4060")).id;
  const ok = await control.as.post(creditUrl(control, cid), { date, lines: [stdLine(100, c4060)] });
  expect(ok.status, ok.text).toBe(201);

  const t = await newTenant();
  const id = await issueMixed(t, 1000, 600);
  const a4060 = (await accountByCode(t, "4060")).id;
  const bad = await t.as.post(creditUrl(t, id), {
    date,
    // CN-SPILL: the unnamed 900 may spill, but the named 700 cannot exceed 4060's 600.
    lines: [stdLine(700, a4060), stdLine(900)],
  });
  expect(bad.status, bad.text).toBe(409);
  expect(await creditRows(id)).toBe(0);
  const good = await t.as.post(creditUrl(t, id), { date, lines: [stdLine(100, a4060)] });
  expect(good.status, good.text).toBe(201);
  expect(good.body.number).toBe(ok.body.number);
});

it("CN-ACCT: a final credit of 1,000 named 4020 plus 600 unnamed is accepted and zeroes every account", async () => {
  const t = await newTenant();
  const id = await issueMixed(t, 1000, 600);
  const a4020 = (await accountByCode(t, "4020")).id;
  const cn = await t.as.post(creditUrl(t, id), {
    date,
    lines: [stdLine(1000, a4020), stdLine(600)],
  });
  expect(cn.status, cn.text).toBe(201);
  for (const code of ["4020", "4060", "2020", "1040"]) expect(await glNet(t, code)).toBe(0);
});

it("CN-ACCT: final credits that overdraw or double-name an account are refused; a valid mix passes", async () => {
  const t = await newTenant();
  const id = await issueMixed(t, 1000, 600);
  const a4020 = (await accountByCode(t, "4020")).id;
  const a4060 = (await accountByCode(t, "4060")).id;
  const post = (lines: unknown[]) => t.as.post(creditUrl(t, id), { date, lines });
  expect((await post([stdLine(1100, a4020), stdLine(500, a4060)])).status).toBe(409);
  expect((await post([stdLine(900, a4020), stdLine(700, a4060)])).status).toBe(409);
  expect((await post([stdLine(1000, a4020), stdLine(600, a4020)])).status).toBe(409);
  expect(await creditRows(id)).toBe(0);
  const ok = await post([stdLine(900, a4020), stdLine(600, a4060), stdLine(100)]);
  expect(ok.status, ok.text).toBe(201);
  for (const code of ["4020", "4060", "2020", "1040"]) expect(await glNet(t, code)).toBe(0);
});

it("CN-ACCT: a USD final credit whose named line overdraws its account is refused", async () => {
  const t = await newTenant();
  const id = await issueMixed(t, 100.01, 60.07, "USD", 3.6725);
  const a4060 = (await accountByCode(t, "4060")).id;
  // 4060 holds 60.07; naming 70 overdraws it however the unnamed 90.08 is placed (CN-SPILL).
  const bad = await t.as.post(creditUrl(t, id), {
    date,
    lines: [stdLine(70, a4060), stdLine(90.08)],
  });
  expect(bad.status, bad.text).toBe(409);
  expect(await creditRows(id)).toBe(0);
});
