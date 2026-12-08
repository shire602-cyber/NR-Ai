// @vitest-environment jsdom
/**
 * T-692: Reports tabs label base-currency figures with the company base currency (one shared
 * hook, useReportBaseCurrency), not a hard-coded AED. AED stays the fallback only when no
 * company currency is known.
 */
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadLocale, translateNow, useI18n } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";
import { ReportsPageContext } from "../../client/src/pages/reports/context";
import { reportBaseCurrency } from "../../client/src/pages/reports/useReportBaseCurrency";
import ProfitLossTab from "../../client/src/pages/reports/tabs/ProfitLossTab";
import PlanningTab from "../../client/src/pages/reports/tabs/PlanningTab";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

function context(baseCurrency?: string) {
  return {
    t,
    dateRange: {},
    selectedCompanyId: "c-1",
    selectedCompany: baseCurrency ? { baseCurrency } : undefined,
    plFetchStatus: "idle",
    reportLoadErrors: {},
    profitLoss: { totalRevenue: 1234.5, totalExpenses: 200, netProfit: 1034.5 },
    planningLoading: false,
    planningReport: {
      budgetTotal: 5000,
      actualTotal: 4200,
      variance: 800,
      projectedEndingBalance: 9100,
      cashMovement: 300,
      budget: null,
      cashWarning: "",
      largestVarianceLines: [],
      projections: [],
      overBudgetLines: 0,
      insights: [],
    },
    secondaryLoadErrors: {},
    hasFocusedReportSelection: false,
    reportSectionClass: () => "",
    locale: "en",
  };
}

async function render(component: () => unknown, baseCurrency?: string) {
  await act(async () =>
    root.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          ReportsPageContext.Provider,
          { value: context(baseCurrency) as never },
          createElement(component as never)
        )
      )
    )
  );
}

describe("T-692 report tabs base currency", () => {
  it("reportBaseCurrency reads the company currency and falls back to AED", () => {
    expect(reportBaseCurrency({ baseCurrency: "USD" })).toBe("USD");
    expect(reportBaseCurrency({ baseCurrency: " " })).toBe("AED");
    expect(reportBaseCurrency(undefined)).toBe("AED");
  });

  it("Profit & loss KPIs show USD and no AED for a USD company", async () => {
    await render(ProfitLossTab, "USD");
    expect(text()).toContain("1,234.50");
    expect(text()).toContain("USD");
    expect(text()).not.toMatch(/AED\s?\d/);
  });

  it("Profit & loss KPIs fall back to AED when the company currency is unknown", async () => {
    await render(ProfitLossTab);
    expect(text()).toContain("AED");
  });

  it("Planning totals show the company currency", async () => {
    await render(PlanningTab, "USD");
    expect(text()).toContain("5,000.00");
    expect(text()).not.toMatch(/AED\s?\d/);
  });
});
