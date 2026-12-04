// @vitest-environment jsdom
/**
 * T-448: the Balances tab cards (customer/vendor balances, inventory, depreciation, fixed assets)
 * label figures with the company base currency, not a hard-coded AED. The server `*Aed` figures
 * are base-currency amounts (booking-rate base fils; raw product and asset amounts), never
 * converted to AED. AED stays the fallback only when no company currency is known.
 */
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadLocale, translateNow, useI18n } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";
import { ReportsPageContext } from "../../client/src/pages/reports/context";
import BalancesTab from "../../client/src/pages/reports/tabs/BalancesTab";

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

const balanceRow = (name: string) => ({
  name,
  currency: "USD",
  openBalance: 10,
  openBalanceAed: 10,
  overdueBalance: 5,
  overdueBalanceAed: 5,
  maxDaysOverdue: 3,
  invoiceCount: 1,
  billCount: 1,
});

function context(baseCurrency?: string) {
  return {
    t,
    dateRange: {},
    selectedCompanyId: "c-1",
    selectedCompany: baseCurrency ? { baseCurrency } : undefined,
    balanceReport: {
      customerOpenAed: 1234.5,
      customerOverdueAed: 111,
      vendorOpenAed: 222,
      netBalanceAed: 1012.5,
      overdueCustomerCount: 1,
      customers: [balanceRow("Cust")],
      vendors: [balanceRow("Vend")],
    },
    balancesLoading: false,
    billAgingLoading: false,
    payableAgingBuckets: [
      { label: "current", labelKey: "reportCenter.bills", count: 1, amount: 77 },
    ],
    payableAgingSummary: { current: 50, overdue: 25, over90: 5, total: 80, billCount: 2 },
    secondaryLoadErrors: {},
    inventoryValuationReport: {
      activeProductCount: 1,
      lowStockCount: 0,
      reviewCount: 0,
      missingCostCount: 0,
      totalStockValueAed: 4321,
      rows: [
        {
          id: "p1",
          name: "Widget",
          unit: "pc",
          isActive: true,
          currentStock: 3,
          unitCost: 9.5,
          stockValueAed: 28.5,
          movementCount: 0,
        },
      ],
    },
    inventoryMovementReport: {
      rows: [],
      movementCount: 0,
      totalMovementValueAed: 0,
    },
    depreciationScheduleReport: {
      rows: [
        {
          id: "d1",
          name: "Laptop",
          remainingDepreciable: 800,
          monthlyDepreciation: 40,
          projectedNetBookValue: 760,
        },
      ],
      periodDepreciationAed: 640,
      annualDepreciationAed: 480,
      readyToPostCount: 0,
      reviewCount: 0,
    },
    fixedAssetRegisterReport: {
      rows: [
        {
          id: "f1",
          name: "Laptop",
          purchaseCost: 1000,
          accumulatedDepreciation: 200,
          netBookValue: 800,
        },
      ],
      byCategory: [{ category: "IT", count: 1, totalNetBookValue: 800 }],
      totalCost: 1000,
      totalNetBookValue: 800,
      reviewCount: 0,
    },
    locale: "en",
    reportSectionClass: () => "",
    hasFocusedReportSelection: false,
  };
}

async function renderTab(baseCurrency?: string) {
  await act(async () =>
    root.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          ReportsPageContext.Provider,
          { value: context(baseCurrency) as never },
          createElement(BalancesTab)
        )
      )
    )
  );
}

describe("T-448 Balances tab currency", () => {
  it("shows USD and no AED for a USD company", async () => {
    await renderTab("USD");
    expect(text()).toContain("1,234.50");
    expect(text()).toContain("4,321.00");
    expect(text()).toContain("640.00");
    expect(text()).toContain("USD");
    // The bucket caption catalog string still names AED (copy, not a figure); no amount may.
    expect(text()).not.toMatch(/AED\s?\d/);
  });

  it("falls back to AED when the company currency is unknown", async () => {
    await renderTab();
    expect(text()).toContain("AED");
  });
});
