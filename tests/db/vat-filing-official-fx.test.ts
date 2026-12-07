/**
 * T-634: VAT is filed in AED at the official rate (UAE VAT Law Art 69) and filing is never
 * blocked by a missing official rate (as Xero / Zoho Books UAE do). fx.toVatFilingCurrency:
 *  1. official rate dated the supply date, no warning;
 *  2. else the latest official rate within 7 days: VAT_FX_RATE_STALE;
 *  3. else the company rate: VAT_FX_RATE_UNOFFICIAL;
 *  4. with no rate at all: NO_EXCHANGE_RATE.
 * An AED document of a foreign-books company is filed at its own AED figures (no round trip).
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

  it("no row for the supply date: latest official rate within 7 days, marked stale", async () => {
    const t = await h.createTenant({ name: "ChfCo", companyColumns: { base_currency: "CHF" } });
    await own(t.company.id, "CHF", 5, "2026-07-10");
    await official("CHF", 4, "2026-07-07");
    const r = await (await toVat())(t.company.id, 10_000, "2026-07-10");
    expect(r).toMatchObject({
      fils: 40_000,
      basis: "official",
      rateDate: "2026-07-07",
      warningCode: "VAT_FX_RATE_STALE",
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

  it("a USD company with a different company rate files at the AED/USD peg, no warning", async () => {
    const t = await h.createTenant({ name: "UsdCo", companyColumns: { base_currency: "USD" } });
    await own(t.company.id, "USD", 4, "2026-07-01");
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
    await issue("2026-08-13", "EUR", 100);

    const { computeVat201 } = await import("../../server/tax/vat-engine");
    const c = await computeVat201({
      companyId: t.company.id,
      from: "2026-07-01",
      to: "2026-09-30",
    });
    // AED invoice: exactly 1,000.00 net / 50.00 VAT. EUR invoice: 100 EUR at the 4.0 official rate
    // of 10 Aug (3 days before the 13 Aug supply) = 400.00 / 20.00.
    expect(c.boxes.box1bDubaiAmount).toBe(1400);
    expect(c.boxes.box1bDubaiVat).toBe(70);
    const warnings = c.issues.filter((i) => i.code.startsWith("VAT_FX_RATE"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      code: "VAT_FX_RATE_STALE",
      severity: "warning",
      supplyDate: "2026-08-13",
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
