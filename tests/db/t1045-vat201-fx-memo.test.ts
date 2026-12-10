/**
 * T-1045: computeVat201 resolves the AED filing rate once per distinct date (per computation)
 * instead of once per box of every document. The whole result must be identical to the old
 * per-row path, which the test rebuilds from `fx.toVatFilingCurrency` (the unchanged single-row
 * service) and swaps in through the registry.
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";
import { DomainError } from "../../server/errors";

const h = useHarness();
const FROM = "2026-01-01";
const TO = "2026-03-31";

async function company(name: string, currency: string) {
  return h.createTenant({
    name,
    companyColumns: {
      base_currency: currency,
      trn_vat_number: "100000000000003",
      emirate: "dubai",
      vat_filing_frequency: "Quarterly",
      vat_period_start_month: 1,
    },
  });
}

const rate = (companyId: string | null, cur: string, r: number, date: string, source: string) =>
  h.sql(
    `INSERT INTO exchange_rates (company_id, base_currency, target_currency, rate, date, source)
     VALUES ($1, $2, 'AED', $3, $4, $5)`,
    [companyId, cur, r, date, source]
  );

async function invoices(
  companyId: string,
  cur: string,
  rows: Array<{ n: string; date: string; type?: string; sub?: number }>
) {
  for (const r of rows) {
    const sub = r.sub ?? 100_000;
    const [inv] = await h.sql<{ id: string }>(
      `INSERT INTO invoices (company_id, number, customer_name, date, currency, subtotal, vat_amount,
         total, base_currency_amount, status, invoice_type, place_of_supply_emirate)
       VALUES ($1, $2, 'C', $3, $4, $5, $6, $7, $7, 'sent', $8, 'dubai') RETURNING id`,
      [
        companyId,
        r.n,
        r.date,
        cur,
        sub,
        Math.round(sub * 0.05),
        Math.round(sub * 1.05),
        r.type ?? "invoice",
      ]
    );
    await h.sql(
      `INSERT INTO invoice_lines (invoice_id, description, quantity, unit_price, vat_rate, vat_supply_type, net_amount)
       VALUES ($1, 'L1', 1, $2, 0.05, 'standard_rated', $2), ($1, 'L2', 3, 333, 0.05, 'standard_rated', 999)`,
      [inv.id, sub]
    );
  }
}

type Fx = typeof import("../../server/services/fx");
type ConvertResult = Awaited<ReturnType<Fx["convert"]>>;
type VatFxWarningCode = "VAT_FX_RATE_STALE" | "VAT_FX_RATE_UNOFFICIAL";
const VAT_FILING_CURRENCY = "AED";

/**
 * toVatFilingCurrency exactly as it was on the base (commit 4d261698c), pasted here so the "old"
 * path shares no code with the new converter. It still calls the shared getRate/convert/findRow.
 */
async function baseToVatFilingCurrency(
  fx: Fx,
  companyId: string,
  baseFils: number,
  documentDate: Date | string,
  tx?: any
): Promise<any> {
  const { getCompanyBaseCurrency, toIsoDate, convert, isPeggedPair, PEG_SOURCE } = fx;
  const VAT_OFFICIAL_RATE_MAX_AGE_DAYS = fx.VAT_OFFICIAL_RATE_MAX_AGE_DAYS;
  const VAT_OFFICIAL_RATE_QUIET_DAYS = fx.VAT_OFFICIAL_RATE_QUIET_DAYS;
  const baseCurrency = await getCompanyBaseCurrency(companyId, tx);
  const asOfIso = toIsoDate(documentDate, "date");
  if (baseCurrency === VAT_FILING_CURRENCY) {
    return {
      filingCurrency: VAT_FILING_CURRENCY,
      fils: baseFils,
      rate: "1.000000",
      baseCurrency,
      basis: "identity",
      rateDate: asOfIso,
      rateSource: "identity",
      rateAgeDays: 0,
      rateScope: "identity",
    };
  }
  const maxAgeDays = VAT_OFFICIAL_RATE_MAX_AGE_DAYS;
  const isOfficial = (r: ConvertResult) =>
    r.scope === "system" && (r.source === "cbuae" || r.source === "fta" || r.source === PEG_SOURCE);
  const pegged = isPeggedPair(baseCurrency, VAT_FILING_CURRENCY);

  let oldOfficial: ConvertResult | null = null;
  let c: ConvertResult | null = null;
  let warn: VatFxWarningCode | undefined;
  try {
    const r = await convert(companyId, baseFils, baseCurrency, VAT_FILING_CURRENCY, asOfIso, {
      tx,
      officialOnly: true,
      maxAgeDays,
    });
    if (!r.stale) {
      c = r;
      // The dirham is fixed to the dollar, so a dated USD/AED row is never "stale".
      warn = pegged || r.ageDays <= VAT_OFFICIAL_RATE_QUIET_DAYS ? undefined : "VAT_FX_RATE_STALE";
    } else {
      oldOfficial = r;
    }
  } catch (err) {
    if (!(err instanceof DomainError) || err.code !== "NO_EXCHANGE_RATE") throw err;
  }
  if (!c) {
    let other: ConvertResult | null = null;
    try {
      other = await convert(companyId, baseFils, baseCurrency, VAT_FILING_CURRENCY, asOfIso, {
        tx,
        maxAgeDays,
      });
    } catch (err) {
      if (!(err instanceof DomainError) || err.code !== "NO_EXCHANGE_RATE") throw err;
    }
    if (other && other.scope === "company" && !other.stale) {
      c = other;
      warn = "VAT_FX_RATE_UNOFFICIAL";
    } else if (oldOfficial) {
      c = oldOfficial;
      warn = "VAT_FX_RATE_STALE";
    } else if (other) {
      c = other;
      warn = isOfficial(other) ? "VAT_FX_RATE_STALE" : "VAT_FX_RATE_UNOFFICIAL";
    } else {
      throw new DomainError(
        "NO_EXCHANGE_RATE",
        422,
        { from: baseCurrency, to: VAT_FILING_CURRENCY, date: asOfIso, rateType: "spot" },
        `No ${baseCurrency}→${VAT_FILING_CURRENCY} exchange rate on or before ${asOfIso}`
      );
    }
  }
  return {
    filingCurrency: VAT_FILING_CURRENCY,
    fils: c.convertedFils,
    rate: c.rateText,
    baseCurrency,
    basis: isOfficial(c) ? "official" : "company",
    rateDate: c.date,
    rateSource: c.source,
    rateAgeDays: c.ageDays,
    rateScope: c.scope,
    ...(warn ? { warningCode: warn } : {}),
  };
}

/** The pre-T-1045 behaviour: every conversion is its own toVatFilingCurrency call. */
async function compute(companyId: string, mode: "old" | "new") {
  const { provide } = await import("../../server/platform/service-registry");
  const fx = await import("../../server/services/fx");
  fx.registerFxServices();
  const { computeVat201 } = await import("../../server/tax/vat-engine");
  const real = fx.createVatFilingConverter;
  if (mode === "old") {
    provide(
      "fx.createVatFilingConverter",
      ((cid: string, tx?: any) => (fils: number, date: Date | string) =>
        baseToVatFilingCurrency(fx, cid, fils, date, tx)) as typeof real,
      { replace: true }
    );
  }
  try {
    return await computeVat201({ companyId, from: FROM, to: TO });
  } finally {
    provide("fx.createVatFilingConverter", real, { replace: true });
  }
}

/** Same result object, or the same error (code, status, details, message). */
async function settle(companyId: string, mode: "old" | "new") {
  try {
    return { ok: await compute(companyId, mode) };
  } catch (e: any) {
    return { err: { code: e.code, status: e.status, details: e.details, message: e.message } };
  }
}

async function expectSame(companyId: string) {
  const oldR = await settle(companyId, "old");
  const newR = await settle(companyId, "new");
  expect(newR).toEqual(oldR);
  return newR;
}

describe("T-1045 VAT 201 FX memo equals the per-row conversion", () => {
  it("foreign currency: stale, unofficial, missing rate, mid-period change, edges, credit notes", async () => {
    const t = await company("EurMemo", "EUR");
    const c = t.company.id;
    // Official weekday-ish rows, a rate change on 02-15, then nothing after 03-10 (stale later).
    for (const [d, r] of [
      ["2026-01-05", 4.0],
      ["2026-01-12", 4.1],
      ["2026-02-13", 4.25],
      ["2026-02-16", 4.4],
      ["2026-03-10", 4.5],
    ] as const) {
      await rate(null, "EUR", r, d, "cbuae");
    }
    await rate(c, "EUR", 4.9, "2026-03-20", "manual");
    await invoices(c, "EUR", [
      { n: "E-2", date: "2026-01-05", sub: 77_777 },
      { n: "E-3", date: "2026-01-12" },
      { n: "E-4", date: "2026-01-12", sub: 12_345 },
      { n: "E-5", date: "2026-02-14", sub: 99_999 }, // weekend after 02-13
      { n: "E-6", date: "2026-02-15" },
      { n: "E-7", date: "2026-02-16", sub: 55_555 },
      { n: "E-8", date: "2026-03-18" }, // stale official (8+ days), no company row yet
      { n: "E-9", date: "2026-03-31", sub: 33_333 }, // last day, company row within 7 days
      { n: "E-10", date: "2026-03-31", type: "credit_note", sub: 20_000 },
      { n: "E-11", date: "2026-01-12", type: "credit_note", sub: 10_001 },
      { n: "E-12", date: "2026-04-01" }, // outside the period
      { n: "E-13", date: "2025-12-31" },
    ]);
    const res = await expectSame(c);
    expect(res.err).toBeUndefined();
    const r = res.ok!;
    const codes = (r.issues as Array<{ code: string }>).map((i) => i.code);
    expect(codes.some((x) => x.startsWith("VAT_FX_RATE"))).toBe(true);
    expect(r.currency.converted).toBe(true);
    expect(r.currency.rates.length).toBeGreaterThan(3);
  });

  it("a date with no rate at all fails identically (NO_EXCHANGE_RATE)", async () => {
    const t = await company("NokMemo", "NOK");
    await invoices(t.company.id, "NOK", [
      { n: "N-1", date: "2026-01-10" },
      { n: "N-2", date: "2026-01-10", sub: 4_000 },
      { n: "N-3", date: "2026-02-10" },
    ]);
    const res = await expectSame(t.company.id);
    expect(res.err?.code).toBe("NO_EXCHANGE_RATE");
  });

  it("two companies with different own rates for the same date keep their own rate", async () => {
    const a = await company("SekA", "SEK");
    const b = await company("SekB", "SEK");
    await rate(a.company.id, "SEK", 3, "2026-02-01", "manual");
    await rate(b.company.id, "SEK", 5, "2026-02-01", "manual");
    for (const t of [a, b]) {
      await invoices(t.company.id, "SEK", [
        { n: "S-1", date: "2026-02-03" },
        { n: "S-2", date: "2026-02-03", sub: 4_321 },
      ]);
    }
    const ra = (await expectSame(a.company.id)).ok!;
    const rb = (await expectSame(b.company.id)).ok!;
    expect(ra.currency.rates[0].rate).not.toBe(rb.currency.rates[0].rate);
    expect(ra.boxesFils).not.toEqual(rb.boxesFils);
  });

  it("a stored-inverse rate (AED to EUR row) and negative amounts convert identically", async () => {
    const t = await company("InvMemo", "EUR");
    const c = t.company.id;
    await h.sql(
      `INSERT INTO exchange_rates (company_id, base_currency, target_currency, rate, date, source)
       VALUES (NULL, 'AED', 'EUR', 0.243902, '2026-02-02', 'cbuae')`
    );
    await invoices(c, "EUR", [
      { n: "I-1", date: "2026-02-03", sub: 12_345 },
      { n: "I-2", date: "2026-02-05", type: "credit_note", sub: 7_001 },
      { n: "I-3", date: "2026-02-05", sub: 999_999 },
    ]);
    const res = await expectSame(c);
    expect(res.err).toBeUndefined();
    // Direct, including negative and zero amounts, old function vs new converter.
    const fx = await import("../../server/services/fx");
    const conv = fx.createVatFilingConverter(c);
    for (const date of ["2026-02-03", "2026-02-05", "2026-02-03"]) {
      for (const amt of [-12_345, -1, 0, 1, 7, 999_999]) {
        expect(await conv(amt, date)).toEqual(await baseToVatFilingCurrency(fx, c, amt, date));
      }
    }
  });

  it("a USD company files at the peg with no rate rows", async () => {
    const t = await company("UsdMemo", "USD");
    await invoices(t.company.id, "USD", [
      { n: "U-1", date: "2026-02-03" },
      { n: "U-2", date: "2026-02-04", sub: 4_321 },
    ]);
    const r = (await expectSame(t.company.id)).ok!;
    expect(r.currency.converted).toBe(true);
    expect(r.currency.rates.length).toBeGreaterThan(0);
  });

  it("an AED company is untouched", async () => {
    const t = await company("AedMemo", "AED");
    await invoices(t.company.id, "AED", [{ n: "A-1", date: "2026-02-03" }]);
    const r = (await expectSame(t.company.id)).ok!;
    expect(r.currency.converted).toBe(false);
  });

  it("query count no longer grows with the number of documents", async () => {
    const t = await company("CntEur", "EUR");
    const c = t.company.id;
    await rate(null, "EUR", 4, "2026-01-01", "cbuae");
    const count = async (n: number) => {
      await h.sql(
        `INSERT INTO invoices (company_id, number, customer_name, date, currency, subtotal, vat_amount,
           total, base_currency_amount, status, place_of_supply_emirate)
         SELECT $1, 'Q' || $2::int || '-' || g, 'C', TIMESTAMP '2026-01-01' + (g % 60) * interval '1 day',
           'EUR', 100000, 5000, 105000, 105000, 'sent', 'dubai' FROM generate_series(1, $2::int) g`,
        [c, n]
      );
      await h.sql(
        `INSERT INTO invoice_lines (invoice_id, description, quantity, unit_price, vat_rate, vat_supply_type, net_amount)
         SELECT id, 'L', 1, 100000, 0.05, 'standard_rated', 100000 FROM invoices
          WHERE company_id = $1 AND number LIKE 'Q' || $2::int || '-%'`,
        [c, n]
      );
      const { pool } = await import("../../server/db");
      const { computeVat201 } = await import("../../server/tax/vat-engine");
      let q = 0;
      const orig = pool.query.bind(pool);
      (pool as any).query = (...a: any[]) => {
        q++;
        return (orig as any)(...a);
      };
      try {
        await computeVat201({ companyId: c, from: FROM, to: TO });
      } finally {
        (pool as any).query = orig;
      }
      return q;
    };
    const small = await count(50);
    const large = await count(400);
    // Old path: about 2 queries per document (hundreds more). New: only one per distinct date.
    expect(small).toBeGreaterThan(0);
    expect(large).toBeGreaterThan(0);
    expect(large).toBeLessThanOrEqual(small + 70);
    expect(large).toBeLessThan(200);
  }, 300000);
});
