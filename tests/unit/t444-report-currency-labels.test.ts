// @vitest-environment jsdom
/**
 * T-444: the P&L sections, balance sheet and payable-aging cards label figures with the report
 * currency the server sent (`reportCurrency`), not a hard-coded AED. AED stays the fallback only
 * when the payload carries no currency.
 */
import { createElement, act, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadLocale, translateNow, useI18n } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";
import { ReportsPageContext } from "../../client/src/pages/reports/context";
import { ProfitLossSections } from "../../client/src/pages/reports/StatementParts";
import BalanceSheetTab from "../../client/src/pages/reports/tabs/BalanceSheetTab";
import BalancesTab from "../../client/src/pages/reports/tabs/BalancesTab";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const line = (accountCode: string, accountName: string, amount: number) => ({
  accountCode,
  accountName,
  amount,
});
const section = (total: number, lines = [line("4000", "Consulting income", total)]) => ({
  total,
  lines,
});

let container: HTMLDivElement;
let root: Root;

beforeAll(async () => {
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

beforeEach(() => {
  useI18n.getState().setLocale("en");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const t = new Proxy({}, { get: (_o, key: string) => translateNow(key) });
const text = () => container.textContent ?? "";

async function render(node: ReturnType<typeof createElement>) {
  await act(async () => root.render(node));
}

function inContext(Tab: ComponentType, value: Record<string, unknown>) {
  return createElement(
    QueryClientProvider,
    { client: queryClient },
    createElement(
      ReportsPageContext.Provider,
      { value: { t, dateRange: {}, selectedCompanyId: "c-1", ...value } as never },
      createElement(Tab)
    )
  );
}

const plPayload = (reportCurrency?: string) => ({
  reportCurrency,
  netProfit: 700,
  sections: {
    revenue: section(1000),
    costOfSales: section(300, [line("5000", "Cost of goods", 300)]),
    operatingExpenses: section(0, []),
    otherIncome: section(0, []),
    otherExpenses: section(0, []),
  },
});

const balanceSheet = (reportCurrency?: string) => ({
  reportCurrency,
  assets: [line("1010", "Main bank", 2345.5)],
  liabilities: [line("2010", "Payables", 100)],
  equity: [line("3000", "Capital", 2245.5)],
  totalAssets: 2345.5,
  totalLiabilities: 100,
  totalEquity: 2245.5,
});

describe("T-444 report currency labels", () => {
  it("P&L sections show USD, not AED, for a USD report", async () => {
    await render(createElement(ProfitLossSections, { report: plPayload("USD") }));
    expect(text()).toContain("USD");
    expect(text()).not.toContain("AED");
    expect(text()).toContain("1,000.00");
  });

  it("P&L sections fall back to AED when the payload has no currency", async () => {
    await render(createElement(ProfitLossSections, { report: plPayload() }));
    expect(text()).toContain("AED");
  });

  it("balance sheet shows USD, not AED, for a USD report", async () => {
    await render(
      inContext(BalanceSheetTab, {
        balanceSheet: balanceSheet("USD"),
        bsFetchStatus: "idle",
        reportLoadErrors: {},
      })
    );
    expect(text()).toContain("2,345.50");
    expect(text()).toContain("USD");
    expect(text()).not.toContain("AED");
  });

  it("balance sheet falls back to AED when the payload has no currency", async () => {
    await render(
      inContext(BalanceSheetTab, {
        balanceSheet: balanceSheet(),
        bsFetchStatus: "idle",
        reportLoadErrors: {},
      })
    );
    expect(text()).toContain("AED");
  });

  it("payable aging cards use the aging report currency", async () => {
    const ctx = {
      balanceReport: { vendors: [], customers: [] },
      balancesLoading: false,
      billAgingLoading: false,
      payableAgingBuckets: [],
      payableAgingSummary: {
        current: 50,
        overdue: 25,
        over90: 5,
        total: 80,
        billCount: 2,
        reportCurrency: "USD",
      },
      secondaryLoadErrors: {},
      depreciationScheduleReport: { rows: [] },
      fixedAssetRegisterReport: { rows: [], byCategory: [] },
      inventoryMovementReport: { rows: [], movementCount: 0 },
      inventoryValuationReport: { rows: [] },
      locale: "en",
      reportSectionClass: () => "",
      hasFocusedReportSelection: false,
      dateRange: {},
    };
    await render(inContext(BalancesTab, ctx));
    expect(text()).toContain("USD");
    expect(text()).toContain("50.00");
  });
});
