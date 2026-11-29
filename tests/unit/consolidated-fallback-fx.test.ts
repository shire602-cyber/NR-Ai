/**
 * T-055: the client fallback consolidation must never add amounts in different base currencies.
 * FX translation needs tenant-scoped rates, which live on the server (company-group engine).
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { buildComparisonRows } from "../../client/src/pages/reports/comparisons/buildComparisonRows";
import { buildComparisonRowsFixture } from "./helpers/comparison-rows-fixture";
import { useReportsAutomationQueue } from "../../client/src/pages/reports/hooks/useReportsAutomationQueue";

// The queue hook is a pure useMemo; run the memo body directly.
vi.mock("react", async (orig) => ({
  ...(await orig<typeof import("react")>()),
  useMemo: (fn: () => unknown) => fn(),
}));

// Any property read returns a harmless stub (0 / [] / callable) for deps the test does not care about.
function stub(): unknown {
  const fn = () => stub();
  return new Proxy(fn, {
    get: (_t, key) => (key === Symbol.toPrimitive ? () => 0 : key === "length" ? 0 : stub()),
    apply: () => stub(),
  });
}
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
    expect(report.totalRevenue).toBeNull();
    expect(report.totalAssets).toBeNull();
    expect(report.netProfit).toBeNull();
    expect(report.balanceDifference).toBeNull();
    // Per-entity columns are kept in each entity's own currency.
    expect(report.rows.map((r) => [r.baseCurrency, r.revenue]).sort()).toEqual([
      ["AED", 1000],
      ["USD", 500],
    ]);
    const sheets = prepareConsolidatedStatementsForExport(report as never);
    const metrics = sheets[0].rows.map((r: { metric: string }) => r.metric);
    expect(metrics).toContain("Totals");
    expect(metrics).not.toContain("Revenue (AED)");
    const entityHeaders = sheets[1].columns.map((c: { header: string }) => c.header);
    expect(entityHeaders.some((h: string) => h.includes("(AED)"))).toBe(false);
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

  it("sums same-currency non-AED entities in that currency", () => {
    const report = buildConsolidatedStatementsReport(
      [source("a", "USD", 1000), source("b", "USD", 500)],
      "2026"
    );
    expect(report.currency).toBe("USD");
    expect(report.totalsTranslated).toBe(true);
    expect(report.totalRevenue).toBe(1500);
    expect(report.multiCurrencyEntityCount).toBe(0);
  });

  it("omits the consolidated comparison rows when totals are withheld", () => {
    const withheld = buildConsolidatedStatementsReport(
      [source("a", "AED", 1000), source("b", "USD", 500)],
      "2026"
    );
    const base = buildComparisonRowsFixture();
    const rows = buildComparisonRows({
      ...base,
      consolidatedStatementsReport: { ...withheld } as never,
    });
    const ids = rows.map((r) => r.id);
    for (const id of [
      "consolidated-revenue",
      "consolidated-expenses",
      "consolidated-net-profit",
      "consolidated-margin",
    ])
      expect(ids).not.toContain(id);
    expect(ids).toContain("consolidation-review-items");
    const summed = buildComparisonRows(base).map((r) => r.id);
    expect(summed).toContain("consolidated-revenue");
  });

  it("leaves the automation queue amount undefined when totals are withheld", () => {
    const withheld = buildConsolidatedStatementsReport(
      [source("a", "AED", 1000), source("b", "USD", 500)],
      "2026"
    );
    const deps = new Proxy(
      { consolidatedStatementsReport: withheld },
      { get: (t, key) => (key in t ? (t as never)[key] : stub()) }
    );
    const queue = useReportsAutomationQueue(deps as never) as unknown as {
      automationQueue: { id: string; amount?: number }[];
    };
    const items = (queue.automationQueue ?? queue) as { id: string; amount?: number }[];
    const item = items.find((i) => i.id === "consolidated-statements-review");
    expect(item).toBeDefined();
    expect(item?.amount).toBeUndefined();
  });

  it("gives the roll-up queue item an amount only when the report currency is AED", () => {
    const queueItem = (sources: ReturnType<typeof source>[]) => {
      const deps = new Proxy(
        { consolidatedStatementsReport: buildConsolidatedStatementsReport(sources, "2026") },
        { get: (t, key) => (key in t ? (t as never)[key] : stub()) }
      );
      const queue = useReportsAutomationQueue(deps as never) as unknown as
        { id: string; amount?: number }[] | { automationQueue: { id: string; amount?: number }[] };
      const items = Array.isArray(queue) ? queue : queue.automationQueue;
      return items.find((i) => i.id === "consolidated-statements-review");
    };
    // Two USD entities with net profit 1,000 + 500 = 1,500: no AED amount is invented.
    const usd = queueItem([source("a", "USD", 2000), source("b", "USD", 1000)]);
    expect(usd?.amount).toBeUndefined();
    const aed = queueItem([source("a", "AED", 2000), source("b", "AED", 1000)]);
    expect(aed?.amount).toBe(1500);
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
    expect(ar["reportCenter.text.consTotalsNeedGroup"]).toContain("تحويل العملات");
    expect(en["reportCenter.text.consTotalsNeedGroup"]).toContain("company group");
  });
});
