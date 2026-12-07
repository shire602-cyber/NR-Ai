/**
 * T-634: VAT is filed in AED at the official rate (UAE VAT Law Art 69) and filing is never
 * blocked by a missing official rate (as Xero / Zoho Books UAE do). fx.toVatFilingCurrency:
 *  1. latest official rate within 7 days: no warning up to 3 days back (weekend), else STALE;
 *  2. else a company row within 7 days: VAT_FX_RATE_UNOFFICIAL;
 *  3. else the latest official row of any age: VAT_FX_RATE_STALE with its age;
 *  4. else any stored rate: VAT_FX_RATE_UNOFFICIAL; with no rate at all: NO_EXCHANGE_RATE.
 * An AED document of a foreign-books company is filed at its own AED figures (no round trip).
 * System rows are shared by every test in the file, so each test uses its own currency.
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";
import type { FxToVatFilingCurrency } from "../../server/services/fx";

const h = useHarness();
const TRN = "100000000000003";

async function toVat() {
  const { resolve } = await import("../../server/platform/service-registry");
  return resolve<FxToVatFilingCurrency>("fx.toVatFilingCurrency");
}

const official = (from: string, rate: number, date: string, source = "cbuae") =>
  h.sql(
    `INSERT INTO exchange_rates (company_id, base_currency, target_currency, rate, date, source)
     VALUES (NULL, $1, 'AED', $2, $3, $4)`,
    [from, rate, date, source]
  );
const own = (companyId: string, from: string, rate: number, date: string) =>
  h.sql(
    `INSERT INTO exchange_rates (company_id, base_currency, target_currency, rate, date, source)
     VALUES ($1, $2, 'AED', $3, $4, 'manual')`,
    [companyId, from, rate, date]
  );

describe("T-634 toVatFilingCurrency official / stale / unofficial", () => {
  it("official rate on the supply date wins over a different company rate; no warning", async () => {
    const t = await h.createTenant({ name: "EurCo", companyColumns: { base_currency: "EUR" } });
    await own(t.company.id, "EUR", 5, "2026-07-10");
    await official("EUR", 4, "2026-07-10");
    const r = await (await toVat())(t.company.id, 10_000, "2026-07-10");
    expect(r).toMatchObject({
      filingCurrency: "AED",
      baseCurrency: "EUR",
      fils: 40_000,
      basis: "official",
      rateDate: "2026-07-10",
      rateSource: "cbuae",
    });
    expect(r.warningCode).toBeUndefined();
  });

  it("an official rate 4-7 days back is used and marked stale", async () => {
    const t = await h.createTenant({ name: "ChfCo", companyColumns: { base_currency: "CHF" } });
    await own(t.company.id, "CHF", 5, "2026-07-10");
    await official("CHF", 4, "2026-07-04");
    const r = await (await toVat())(t.company.id, 10_000, "2026-07-10");
    expect(r).toMatchObject({
      fils: 40_000,
      basis: "official",
      rateDate: "2026-07-04",
      rateAgeDays: 6,
      warningCode: "VAT_FX_RATE_STALE",
    });
  });

  it("a weekend supply date with the Friday rate gives no warning", async () => {
    const t = await h.createTenant({ name: "CadCo", companyColumns: { base_currency: "CAD" } });
    await official("CAD", 3, "2026-07-03"); // Friday
    const r = await (await toVat())(t.company.id, 10_000, "2026-07-05"); // Sunday
    expect(r).toMatchObject({ fils: 30_000, rateDate: "2026-07-03", rateAgeDays: 2 });
    expect(r.warningCode).toBeUndefined();
  });

  it("an official row dated after the supply date is ignored", async () => {
    const t = await h.createTenant({ name: "SekCo", companyColumns: { base_currency: "SEK" } });
    await own(t.company.id, "SEK", 5, "2026-07-09");
    await official("SEK", 4, "2026-07-12");
    const r = await (await toVat())(t.company.id, 10_000, "2026-07-10");
    expect(r).toMatchObject({
      fils: 50_000,
      rateDate: "2026-07-09",
      warningCode: "VAT_FX_RATE_UNOFFICIAL",
    });
  });

  it("an old official row and no company row: the official row, stale with its age", async () => {
    const t = await h.createTenant({ name: "DkkCo", companyColumns: { base_currency: "DKK" } });
    await official("DKK", 4, "2026-06-01");
    const r = await (await toVat())(t.company.id, 10_000, "2026-07-10");
    expect(r).toMatchObject({
      fils: 40_000,
      basis: "official",
      rateAgeDays: 39,
      warningCode: "VAT_FX_RATE_STALE",
    });
  });

  it("a non-official system row (ecb) is unofficial and not called a company rate", async () => {
    const t = await h.createTenant({ name: "PlnCo", companyColumns: { base_currency: "PLN" } });
    await official("PLN", 1, "2026-07-09", "ecb");
    const r = await (await toVat())(t.company.id, 10_000, "2026-07-10");
    expect(r).toMatchObject({
      fils: 10_000,
      basis: "company",
      rateScope: "system",
      rateSource: "ecb",
      warningCode: "VAT_FX_RATE_UNOFFICIAL",
    });
  });

  it("no official rate within 7 days: the company rate, marked unofficial", async () => {
    const t = await h.createTenant({ name: "GbpCo", companyColumns: { base_currency: "GBP" } });
    await own(t.company.id, "GBP", 5, "2026-07-09");
    await official("GBP", 4, "2026-06-01");
    const r = await (await toVat())(t.company.id, 10_000, "2026-07-10");
    expect(r).toMatchObject({
      fils: 50_000,
      basis: "company",
      rateSource: "manual",
      warningCode: "VAT_FX_RATE_UNOFFICIAL",
    });
  });

  it("no official rate at all: the company rate, marked unofficial (never blocks)", async () => {
    const t = await h.createTenant({ name: "JpyCo", companyColumns: { base_currency: "JPY" } });
    await own(t.company.id, "JPY", 5, "2026-07-01");
    const r = await (await toVat())(t.company.id, 10_000, "2026-07-10");
    expect(r).toMatchObject({ fils: 50_000, warningCode: "VAT_FX_RATE_UNOFFICIAL" });
  });

  it("no rate of any kind: NO_EXCHANGE_RATE", async () => {
    const t = await h.createTenant({ name: "NoRate", companyColumns: { base_currency: "NOK" } });
    await expect((await toVat())(t.company.id, 10_000, "2026-07-10")).rejects.toMatchObject({
      code: "NO_EXCHANGE_RATE",
    });
  });

  it("a USD company with a different company rate files at the peg, no warning", async () => {
    const t = await h.createTenant({ name: "UsdCo", companyColumns: { base_currency: "USD" } });
    await own(t.company.id, "USD", 4, "2026-07-01");
    const r = await (await toVat())(t.company.id, 10_000, "2026-07-10");
    expect(r.fils).toBe(36_725);
    expect(r.rate).toBe("3.672500");
    expect(r.basis).toBe("official");
    expect(r.warningCode).toBeUndefined();
  });

  it("a USD company with no stored rate at all files at the built-in peg, no warning", async () => {
    const t = await h.createTenant({ name: "UsdPeg", companyColumns: { base_currency: "USD" } });
    const r = await (await toVat())(t.company.id, 10_000, "2026-07-10");
    expect(r.fils).toBe(36_725);
    expect(r.warningCode).toBeUndefined();
  });
});

describe("T-634 VAT 201 for a EUR-books company", () => {
  it("files the AED invoice at its own AED amounts and warns about the stale EUR rate", async () => {
    const t = await h.createTenant({
      name: "EurVat",
      companyColumns: {
        base_currency: "EUR",
        trn_vat_number: TRN,
        emirate: "dubai",
        vat_filing_frequency: "Quarterly",
        vat_period_start_month: 1,
      },
    });
    // (System rows are shared by the file, so each test uses its own currency.)
    // Booking rate 1 AED = 0.27 EUR; the official rate 1 EUR = 4 AED does not invert it.
    const bookingRate = await t.as.post(`/api/companies/${t.company.id}/exchange-rates`, {
      fromCurrency: "AED",
      rate: 0.27,
      effectiveDate: "2026-08-05",
    });
    expect(bookingRate.status, bookingRate.text).toBe(201);
    await official("EUR", 4, "2026-08-10");
    const issue = async (date: string, currency: string, unitPrice: number) => {
      const c = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
        customerName: "Acme LLC",
        date,
        currency,
        placeOfSupplyEmirate: "dubai",
        lines: [{ description: "Work", quantity: 1, unitPrice, vatRate: 5 }],
      });
      expect(c.status, c.text).toBe(200);
      const s = await t.as.patch(`/api/invoices/${c.body.id}/status`, { status: "sent" });
      expect(s.status, s.text).toBe(200);
    };
    await issue("2026-08-10", "AED", 1000);
    await issue("2026-08-14", "EUR", 100);

    const { computeVat201 } = await import("../../server/tax/vat-engine");
    const c = await computeVat201({
      companyId: t.company.id,
      from: "2026-07-01",
      to: "2026-09-30",
    });
    // AED invoice: exactly 1,000.00 net / 50.00 VAT. EUR invoice: 100 EUR at the 4.0 official rate
    // of 10 Aug (4 days before the 14 Aug supply) = 400.00 / 20.00.
    expect(c.boxes.box1bDubaiAmount).toBe(1400);
    expect(c.boxes.box1bDubaiVat).toBe(70);
    const warnings = c.issues.filter((i) => i.code.startsWith("VAT_FX_RATE"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      code: "VAT_FX_RATE_STALE",
      severity: "warning",
      supplyDate: "2026-08-14",
      rateDate: "2026-08-10",
    });
    expect(c.complete).toBe(true);

    const gen = await t.as.post(`/api/companies/${t.company.id}/vat-returns/generate`, {
      periodStart: "2026-07-01",
      periodEnd: "2026-09-30",
    });
    expect(gen.status, gen.text).toBe(201);
  });
});

// ── AED documents of a foreign-books company, straight from the tables ───────────────────────

const Q2 = { from: "2026-04-01", to: "2026-06-30" };
const Q3 = { from: "2026-07-01", to: "2026-09-30" };

async function vatCo(name: string, base: string) {
  return h.createTenant({
    name,
    companyColumns: {
      base_currency: base,
      trn_vat_number: TRN,
      emirate: "dubai",
      vat_filing_frequency: "Quarterly",
      vat_period_start_month: 1,
    },
  });
}
async function compute(companyId: string, p: { from: string; to: string }) {
  const { computeVat201 } = await import("../../server/tax/vat-engine");
  return computeVat201({ companyId, from: p.from, to: p.to });
}
async function aedBill(companyId: string, date: string, rate: number, extra = "NULL") {
  const rows = await h.sql<{ id: string }>(
    `INSERT INTO vendor_bills (company_id, vendor_name, bill_number, bill_date, status, currency,
                               exchange_rate, vat_amount, subtotal, total_amount,
                               recoverable_vat_base, recoverable_vat_percent)
     VALUES ($1, 'Gulf Supplies', $2, $3, 'approved', 'AED', $4, 50, 1000, 1050, ${extra}, 100)
     RETURNING id`,
    [companyId, `B-${date}`, date, rate]
  );
  return rows[0].id;
}

describe("T-634 AED documents of a foreign-books company keep their own AED amounts", () => {
  it("full and partial AED credit notes on an AED invoice wash out exactly", async () => {
    const t = await vatCo("HkdVat", "HKD");
    await h.sql(
      `INSERT INTO exchange_rates (company_id, base_currency, target_currency, rate, date, source)
       VALUES ($1, 'AED', 'HKD', 2.13, '2026-08-05', 'manual')`,
      [t.company.id]
    );
    await official("HKD", 0.47, "2026-08-10");
    const created = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
      customerName: "Acme LLC",
      date: "2026-08-10",
      currency: "AED",
      placeOfSupplyEmirate: "dubai",
      lines: [{ description: "Work", quantity: 1, unitPrice: 1234.56, vatRate: 5 }],
    });
    expect(created.status, created.text).toBe(200);
    const sent = await t.as.patch(`/api/invoices/${created.body.id}/status`, { status: "sent" });
    expect(sent.status, sent.text).toBe(200);
    const before = await compute(t.company.id, Q3);
    expect(before.boxes.box1bDubaiAmount).toBe(1234.56);
    expect(before.boxes.box1bDubaiVat).toBe(61.73);

    const url = `/api/companies/${t.company.id}/invoices/${created.body.id}/credit-note`;
    const partial = await t.as.post(url, {
      date: "2026-08-12",
      lines: [{ description: "Work", quantity: 1, unitPrice: 333.33, vatRate: 5 }],
    });
    expect(partial.status, partial.text).toBe(201);
    const mid = await compute(t.company.id, Q3);
    expect(mid.boxes.box1bDubaiAmount).toBe(901.23);
    const rest = await t.as.post(url, { date: "2026-08-13" });
    expect(rest.status, rest.text).toBe(201);
    const after = await compute(t.company.id, Q3);
    expect(after.boxes).toMatchObject({ box1bDubaiAmount: 0, box1bDubaiVat: 0 });
  });

  it("an AED bill scales its recoverable VAT and files AED 1,000 / 25", async () => {
    const t = await vatCo("SgdVat", "SGD");
    // SGD 0.37 per AED: VAT 18.50 SGD booked, of which 9.25 recoverable (half).
    await aedBill(t.company.id, "2026-08-10", 0.37, "9.25");
    const c = await compute(t.company.id, Q3);
    expect(c.boxes.box9ExpensesAmount).toBe(1000);
    expect(c.boxes.box9ExpensesVat).toBe(25);
    expect(c.issues.filter((i) => i.code.startsWith("VAT_FX_RATE"))).toHaveLength(0);
  });

  it("an AED bill and its full debit note net to exactly zero (same period and across periods)", async () => {
    const t = await vatCo("ZarVat", "ZAR");
    const bill = await aedBill(t.company.id, "2026-05-10", 0.27);
    const note = (date: string, n: string) =>
      h.sql(
        `INSERT INTO vendor_debit_notes (company_id, vendor_name, debit_note_number, bill_id,
                                         note_date, currency, exchange_rate, subtotal, vat_amount,
                                         total_amount, status)
         VALUES ($1, 'Gulf Supplies', $2, $3, $4, 'AED', 0.27, 1000, 50, 1050, 'open')`,
        [t.company.id, n, bill, date]
      );
    await note("2026-05-20", "DN-1");
    const same = await compute(t.company.id, Q2);
    expect(same.boxes.box9ExpensesAmount).toBe(0);
    expect(same.boxes.box9ExpensesVat).toBe(0);

    const t2 = await vatCo("ZarVat2", "ZAR");
    const bill2 = await aedBill(t2.company.id, "2026-05-10", 0.27);
    await h.sql(
      `INSERT INTO vendor_debit_notes (company_id, vendor_name, debit_note_number, bill_id,
                                       note_date, currency, exchange_rate, subtotal, vat_amount,
                                       total_amount, status)
       VALUES ($1, 'Gulf Supplies', 'DN-2', $2, '2026-08-20', 'AED', 0.27, 1000, 50, 1050, 'open')`,
      [t2.company.id, bill2]
    );
    const q2 = await compute(t2.company.id, Q2);
    const q3 = await compute(t2.company.id, Q3);
    expect([q2.boxes.box9ExpensesAmount, q2.boxes.box9ExpensesVat]).toEqual([1000, 50]);
    expect([q3.boxes.box9ExpensesAmount, q3.boxes.box9ExpensesVat]).toEqual([-1000, -50]);
  });

  it("an AED receipt (with and without a VAT treatment) files its own AED amounts", async () => {
    const t = await vatCo("TryVat", "TRY");
    // EUR-style example: AED 50.00 VAT at 0.27 books 13.50; it must file as 50.00, not 54.00.
    const receipt = async (merchant: string) => {
      const rows = await h.sql<{ id: string }>(
        `INSERT INTO receipts (company_id, merchant, date, amount, vat_amount, currency, exchange_rate, posted, uploaded_by)
         VALUES ($1, $2, '2026-08-10', 1000, 50, 'AED', 0.27, true, $3) RETURNING id`,
        [t.company.id, merchant, t.user.id]
      );
      return rows[0].id;
    };
    const withTreatment = await receipt("Treated");
    await h.sql(
      `INSERT INTO receipt_vat_treatments (receipt_id, company_id, supply_type, vat_base,
                                           recoverable_vat, net_base)
       VALUES ($1, $2, 'standard_rated', 13.5, 6.75, 270)`,
      [withTreatment, t.company.id]
    );
    await receipt("Plain");
    const c = await compute(t.company.id, Q3);
    // Treated: net 1000, VAT 50, half recoverable = 25. Plain: net 1000, recoverable 50.
    expect(c.boxes.box9ExpensesAmount).toBe(2000);
    expect(c.boxes.box9ExpensesVat).toBe(75);
  });

  it("UNOFFICIAL comes through computeVat201 as a non-blocking warning", async () => {
    const t = await vatCo("MxnVat", "MXN");
    await own(t.company.id, "MXN", 0.2, "2026-08-05");
    const created = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
      customerName: "Acme LLC",
      date: "2026-08-10",
      currency: "MXN",
      placeOfSupplyEmirate: "dubai",
      lines: [{ description: "Work", quantity: 1, unitPrice: 1000, vatRate: 5 }],
    });
    expect(created.status, created.text).toBe(200);
    const sent = await t.as.patch(`/api/invoices/${created.body.id}/status`, { status: "sent" });
    expect(sent.status, sent.text).toBe(200);
    const c = await compute(t.company.id, Q3);
    expect(c.boxes).toMatchObject({ box1bDubaiAmount: 200, box1bDubaiVat: 10 });
    const w = c.issues.filter((i) => i.code === "VAT_FX_RATE_UNOFFICIAL");
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({
      severity: "warning",
      rateSource: "manual",
      rateDate: "2026-08-05",
    });
    expect(c.complete).toBe(true);
  });
});
