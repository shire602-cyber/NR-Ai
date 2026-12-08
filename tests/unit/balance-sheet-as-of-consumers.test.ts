// @vitest-environment jsdom
/**
 * Balance sheet consumers beyond the tab (follow-up to balance-sheet-as-of.test.ts):
 *  1. the workspace report pack shows the balance sheet as of ONE date (chosen as-of, else the
 *     pack's period end clamped to the UAE day) in its title row and filename;
 *  2. the group consolidation balance sheet is read with `?asOf=` while the consolidated P&L
 *     keeps the period range;
 *  3. XLSX / Google Sheets rows carry the prior-year-end column, merged by account code like the
 *     tab (an account only in the prior snapshot shows 0.00 now).
 */
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareBalanceSheetForExport } from "../../client/src/lib/export";
import { formatDate } from "../../client/src/lib/format-date";
import { useReportsWorkspacePack } from "../../client/src/pages/reports/hooks/useReportsWorkspacePack";
import {
  mergeBalanceSheetRows,
  workspacePackBalanceSheetAsOf,
} from "../../client/src/pages/reports/model/balanceSheetAsOf";
import { reportCatalog, reportPersonaWorkspaces } from "../../client/src/lib/reportCatalog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const line = (accountCode: string, amount: number, accountName = `Acct ${accountCode}`) => ({
  accountCode,
  accountName,
  amount,
});

const withComparison = {
  reportCurrency: "AED",
  asOf: "2026-11-30",
  assets: [line("1000", 120), line("1100", 30)],
  liabilities: [line("2000", 50)],
  equity: [line("3000", 100)],
  totalAssets: 150,
  totalLiabilities: 50,
  totalEquity: 100,
  statement: {
    comparison: {
      asOf: "2025-12-31",
      assets: {
        current: { lines: [line("1000", 80)] },
        nonCurrent: { lines: [line("1500", 40)] },
        total: 120,
      },
      liabilities: {
        current: { lines: [line("2000", 20)] },
        nonCurrent: { lines: [] },
        total: 20,
      },
      equity: { lines: [line("3000", 100)] },
      totalAssets: 120,
      totalLiabilities: 20,
      totalEquity: 100,
    },
  },
};

beforeAll(async () => {
  const { loadLocale } = await import("../../client/src/lib/i18n");
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

describe("workspace pack balance sheet date", () => {
  const today = "2026-12-08";
  it("uses the chosen as-of, else the period end clamped to the UAE day", () => {
    expect(workspacePackBalanceSheetAsOf("2026-10-31", "2026-12-31", today)).toBe("2026-10-31");
    expect(workspacePackBalanceSheetAsOf(null, "2026-11-30", today)).toBe("2026-11-30");
    expect(workspacePackBalanceSheetAsOf(null, "2027-06-30", today)).toBe(today);
    expect(workspacePackBalanceSheetAsOf(null, null, today)).toBe(today);
    // A chosen date in the future is clamped, an invalid one falls back to the period end.
    expect(workspacePackBalanceSheetAsOf("2027-01-01", "2026-11-30", today)).toBe(today);
    expect(workspacePackBalanceSheetAsOf("garbage", "2026-11-30", today)).toBe("2026-11-30");
  });

  function pack(deps: Record<string, unknown>) {
    const workspace = {
      ...reportPersonaWorkspaces.find((item) => item.persona === "owner"),
      reports: reportCatalog.filter((r) => ["balance-sheet", "profit-loss"].includes(r.id)),
      readyReports: 0,
    };
    const result = useReportsWorkspacePack({
      vatReturns: [],
      automationQueue: [],
      comparisonRows: [],
      personaReportRecommendations: [],
      reportAccountantHandoffSummaries: [],
      reportAutomationOperationSummaries: [],
      reportAutomationRules: [],
      reportAutomationStarterSummaries: [],
      reportAutomationTriggerRuleSummaries: [],
      reportComparisonPresetSummaries: [],
      reportDecisionShortcutSummaries: [],
      reportDeliverySubscriptionSummaries: [],
      reportPackDeliveryReadiness: [],
      reportPackTemplateSummaries: [],
      reportRoadmap: [],
      balanceSheet: withComparison,
      ...deps,
    } as unknown as Parameters<typeof useReportsWorkspacePack>[0]);
    const sheets = result.buildWorkspaceReportPack(
      workspace as unknown as Parameters<typeof result.buildWorkspaceReportPack>[0]
    );
    return { suffix: result.exportDateRangeSuffix, sheets };
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-08T08:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("shows the chosen as-of date in the balance sheet title row and the filename", () => {
    const { suffix, sheets } = pack({
      dateRange: { from: new Date(2026, 0, 1), to: new Date(2026, 11, 31) },
      balanceSheetAsOfChoice: "2026-10-31",
    });
    expect(suffix).toBe("_2026-01-01_to_2026-12-31_balance_sheet_as_of_2026-10-31");
    const bs = sheets.find((s) => s.sheetName === "Balance Sheet");
    expect(bs?.rows[0]?.account).toBe(`As of ${formatDate("2026-10-31", "en")}`);
    // The other sheets keep the period (no as-of title row).
    const pl = sheets.find((s) => s.sheetName === "Profit & Loss");
    expect(pl).toBeDefined();
    expect(JSON.stringify(pl?.rows)).not.toContain("As of");
  });

  it("without a choice uses the period end, clamped to today when it is in the future", () => {
    const ended = pack({
      dateRange: { from: new Date(2026, 0, 1), to: new Date(2026, 10, 30) },
    });
    expect(ended.suffix).toBe("_2026-01-01_to_2026-11-30_balance_sheet_as_of_2026-11-30");
    const future = pack({
      dateRange: { from: new Date(2026, 0, 1), to: new Date(2027, 5, 30) },
    });
    expect(future.suffix).toBe("_2026-01-01_to_2027-06-30_balance_sheet_as_of_2026-12-08");
    const bs = future.sheets.find((s) => s.sheetName === "Balance Sheet");
    expect(bs?.rows[0]?.account).toBe(`As of ${formatDate("2026-12-08", "en")}`);
  });
});

describe("balance sheet XLSX / Google Sheets rows", () => {
  it("adds the prior-year-end column merged by account code", () => {
    const sheet = prepareBalanceSheetForExport(withComparison);
    expect(sheet.columns.map((c) => c.key)).toEqual(["account", "code", "amount", "priorAmount"]);
    expect(sheet.columns[3].header).toContain("Prior year end");
    expect(sheet.columns[3].header).toContain("(AED)");
    const byCode = (code: string) => sheet.rows.find((r) => r.code === code);
    expect(byCode("1000")).toMatchObject({ amount: "120.00", priorAmount: "80.00" });
    // Only now: no prior balance.
    expect(byCode("1100")).toMatchObject({ amount: "30.00", priorAmount: "0.00" });
    // Only in the prior snapshot: shows 0.00 now.
    expect(byCode("1500")).toMatchObject({ amount: "0.00", priorAmount: "40.00" });
    expect(byCode("2000")).toMatchObject({ amount: "50.00", priorAmount: "20.00" });
    const total = sheet.rows.find((r) => r.account === "Total Assets");
    expect(total).toMatchObject({ amount: "150.00", priorAmount: "120.00" });
  });

  it("is unchanged (three columns) without comparison data", () => {
    const { statement: _statement, ...plain } = withComparison;
    const sheet = prepareBalanceSheetForExport(plain);
    expect(sheet.columns.map((c) => c.key)).toEqual(["account", "code", "amount"]);
    expect(sheet.rows.every((r) => !("priorAmount" in r))).toBe(true);
  });

  it("shares one merge with the tab", () => {
    expect(mergeBalanceSheetRows([line("1", 5)], [line("1", 3), line("2", 4)])).toEqual([
      { item: line("1", 5), amount: 5, priorAmount: 3 },
      { item: line("2", 4), amount: 0, priorAmount: 4 },
    ]);
  });
});

describe("group consolidation balance sheet query", () => {
  let container: HTMLDivElement;
  let root: Root;
  const urls: string[] = [];
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  beforeEach(() => {
    urls.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        urls.push(url);
        if (url.includes("/api/csrf-token")) return json({ csrfToken: "x" });
        if (url.includes("consolidated-statements")) {
          const asOf = url.includes("asOf=");
          return json({
            group: { id: "g1", name: "Grp", reportingCurrency: "AED" },
            entities: [],
            eliminations: [],
            consolidated: {
              profitAndLoss: { revenue: 777, netProfit: 111 },
              balanceSheet: { totalAssets: asOf ? 4242 : 1 },
            },
          });
        }
        if (url.includes("/api/company-groups")) return json([{ id: "g1", name: "Grp" }]);
        return json({});
      })
    );
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });

  it("reads the balance sheet with asOf and the P&L with the period range only", async () => {
    const [{ queryClient }, { GroupConsolidationPanel }] = await Promise.all([
      import("../../client/src/lib/queryClient"),
      import("../../client/src/pages/reports/GroupConsolidation"),
    ]);
    queryClient.clear();
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(GroupConsolidationPanel, { from: "2026-01-01", to: "2026-03-31" })
        )
      );
    });
    for (let i = 0; i < 10; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }
    const statements = urls.filter((u) => u.includes("consolidated-statements"));
    const pl = statements.filter((u) => u.includes("from=2026-01-01"));
    const bs = statements.filter((u) => u.includes("asOf="));
    expect(pl).toHaveLength(1);
    expect(pl[0]).toContain("to=2026-03-31");
    expect(pl[0]).not.toContain("asOf");
    expect(bs).toHaveLength(1);
    expect(bs[0]).not.toContain("from=");
    expect(bs[0]).not.toContain("to=");
    // Same presets UI as the balance sheet, and the assets tile shows the as-of figure.
    expect(container.querySelector('[data-testid="balance-sheet-as-of-filter"]')).not.toBeNull();
    expect(
      container.querySelector('[data-testid="group-consolidated-assets"]')?.textContent
    ).toContain("4,242");
    expect(container.textContent).toContain("777");
    expect(
      container.querySelector('[data-testid="group-consolidated-as-of"]')?.textContent
    ).toContain("As of");
    // Picking another preset re-reads the balance sheet only.
    urls.length = 0;
    await act(async () => {
      (
        container.querySelector('[data-testid="button-bs-as-of-end-of-last-year"]') as HTMLElement
      ).click();
    });
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }
    const after = urls.filter((u) => u.includes("consolidated-statements"));
    expect(after).toHaveLength(1);
    expect(after[0]).toMatch(/asOf=\d{4}-12-31/);
  }, 30_000);
});
