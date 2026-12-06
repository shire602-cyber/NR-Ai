/**
 * T-634: VAT is filed in AED at the official rate (UAE VAT Law Art 69). fx.toVatFilingCurrency
 * must ignore a company's own manual rate; with no official rate (and no AED/USD peg) it refuses
 * with NO_EXCHANGE_RATE instead of falling back to the company rate.
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";
import type { FxToVatFilingCurrency } from "../../server/services/fx";

const h = useHarness();

async function toVat() {
  const { resolve } = await import("../../server/platform/service-registry");
  return resolve<FxToVatFilingCurrency>("fx.toVatFilingCurrency");
}

describe("T-634 toVatFilingCurrency uses official rates only", () => {
  it("a company EUR/AED rate that differs from the official one is ignored", async () => {
    const t = await h.createTenant({ name: "EurCo", companyColumns: { base_currency: "EUR" } });
    await h.sql(
      `INSERT INTO exchange_rates (company_id, base_currency, target_currency, rate, date, source)
       VALUES ($1, 'EUR', 'AED', 5, '2026-07-01', 'manual')`,
      [t.company.id]
    );
    await h.sql(
      `INSERT INTO exchange_rates (company_id, base_currency, target_currency, rate, date, source)
       VALUES (NULL, 'EUR', 'AED', 4, '2026-07-01', 'cbuae')`
    );
    const r = await (await toVat())(t.company.id, 10_000, "2026-07-10");
    expect(r).toMatchObject({ filingCurrency: "AED", baseCurrency: "EUR", fils: 40_000 });
    expect(r.rate).toMatch(/^4\.0/);
  });

  it("with only a company rate and no official rate it refuses (NO_EXCHANGE_RATE)", async () => {
    const t = await h.createTenant({ name: "GbpCo", companyColumns: { base_currency: "GBP" } });
    await h.sql(
      `INSERT INTO exchange_rates (company_id, base_currency, target_currency, rate, date, source)
       VALUES ($1, 'GBP', 'AED', 5, '2026-07-01', 'manual')`,
      [t.company.id]
    );
    await expect((await toVat())(t.company.id, 10_000, "2026-07-10")).rejects.toMatchObject({
      code: "NO_EXCHANGE_RATE",
    });
  });

  it("a USD company with a different company rate files at the AED/USD peg", async () => {
    const t = await h.createTenant({ name: "UsdCo", companyColumns: { base_currency: "USD" } });
    await h.sql(
      `INSERT INTO exchange_rates (company_id, base_currency, target_currency, rate, date, source)
       VALUES ($1, 'USD', 'AED', 4, '2026-07-01', 'manual')`,
      [t.company.id]
    );
    const r = await (await toVat())(t.company.id, 10_000, "2026-07-10");
    expect(r.fils).toBe(36_725);
  });
});
