/**
 * T-055: the client fallback consolidation must never add amounts in different base currencies.
 * FX translation needs tenant-scoped rates, which live on the server (company-group engine).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { buildConsolidatedStatementsReport } from "../../client/src/pages/reports/model/reportDocuments";
import { prepareConsolidatedStatementsForExport } from "../../client/src/lib/export";

function source(id: string, baseCurrency: string, revenue: number) {
  return {
    companyId: id,
    companyName: `Co ${id}`,
    companyType: "llc",
    baseCurrency,
    profitLoss: { totalRevenue: revenue, totalExpenses: revenue / 2, netProfit: revenue / 2 },
    balanceSheet: { totalAssets: 100, totalLiabilities: 40, totalEquity: 60 },
  } as never;
}

describe("T-055 consolidated fallback with mixed currencies", () => {
  beforeAll(async () => {
    const { loadLocale } = await import("../../client/src/lib/i18n");
    await Promise.all([loadLocale("en"), loadLocale("ar")]);
  });

  it("withholds totals and shows the notice when currencies differ", () => {
    const report = buildConsolidatedStatementsReport(
      [source("a", "AED", 1000), source("b", "USD", 500)],
      "2026"
    );
    expect(report.totalsTranslated).toBe(false);
    expect(report.totalsNotice).toBe("Totals need a company group to translate currencies.");
    expect(report.totalRevenue).toBe(0);
    expect(report.totalAssets).toBe(0);
    expect(report.netProfit).toBe(0);
    // Per-entity columns are kept in each entity's own currency.
    expect(report.rows.map((r) => [r.baseCurrency, r.revenue]).sort()).toEqual([
      ["AED", 1000],
      ["USD", 500],
    ]);
    const sheets = prepareConsolidatedStatementsForExport(report as never);
    const metrics = sheets[0].rows.map((r: { metric: string }) => r.metric);
    expect(metrics).toContain("Totals");
    expect(metrics).not.toContain("Revenue (AED)");
  });

  it("still sums same-currency entities", () => {
    const report = buildConsolidatedStatementsReport(
      [source("a", "AED", 1000), source("b", "AED", 500)],
      "2026"
    );
    expect(report.totalsTranslated).toBe(true);
    expect(report.totalsNotice).toBe("");
    expect(report.totalRevenue).toBe(1500);
    expect(report.totalAssets).toBe(200);
  });

  it("has the notice in the Arabic catalog", async () => {
    const ar = (await import("../../client/src/locales/ar/reportCenter.json")).default as Record<
      string,
      string
    >;
    const en = (await import("../../client/src/locales/en/reportCenter.json")).default as Record<
      string,
      string
    >;
    expect(ar["reportCenter.text.consTotalsNeedGroup"]).toMatch(/[؀-ۿ]/);
    expect(en["reportCenter.text.consTotalsNeedGroup"]).toContain("company group");
  });
});
