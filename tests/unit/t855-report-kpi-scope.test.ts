// @vitest-environment jsdom
/**
 * T-855 (audit reports-10): each Reports tab KPI strip shows only on its own reports. Tabs are
 * rendered with the same section-visibility rule the page uses (a section is hidden unless the
 * focused report id is in its list); a strip counts as shown when it carries no `hidden` class.
 */
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadLocale, translateNow, useI18n } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";
import { ReportsPageContext } from "../../client/src/pages/reports/context";
import BalancesTab from "../../client/src/pages/reports/tabs/BalancesTab";
import SalesTab from "../../client/src/pages/reports/tabs/SalesTab";
import CloseTab from "../../client/src/pages/reports/tabs/CloseTab";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeAll(async () => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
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

const noErrors = new Proxy({}, { get: () => null });

function context(selected: string, extra: Record<string, unknown>) {
  const base: Record<string, unknown> = {
    t,
    locale: "en",
    dateRange: {},
    selectedCompanyId: "c-1",
    selectedCompany: { baseCurrency: "AED" },
    secondaryLoadErrors: noErrors,
    hasFocusedReportSelection: true,
    reportSectionClass: (ids: string[], cls?: string) =>
      [cls, ids.includes(selected) ? "" : "hidden"].filter(Boolean).join(" "),
    ...extra,
  };
  return new Proxy(base, {
    get: (target, key: string) =>
      key in target ? target[key] : /Loading$/.test(key) ? false : undefined,
  });
}

async function render(tab: () => ReturnType<typeof createElement>, selected: string, extra = {}) {
  await act(async () =>
    root.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          ReportsPageContext.Provider,
          { value: context(selected, extra) as never },
          createElement(tab)
        )
      )
    )
  );
}

const shown = (testId: string) => {
  const el = container.querySelector(`[data-testid="${testId}"]`);
  expect(el).not.toBeNull();
  return !el!.classList.contains("hidden");
};

const balanceRow = (name: string) => ({
  name,
  currency: "AED",
  openBalance: 10,
  openBalanceAed: 10,
  overdueBalance: 5,
  overdueBalanceAed: 5,
  maxDaysOverdue: 3,
  invoiceCount: 1,
  billCount: 1,
});

const balances = {
  balanceReport: {
    customerOpenAed: 1,
    customerOverdueAed: 1,
    vendorOpenAed: 1,
    netBalanceAed: 0,
    overdueCustomerCount: 0,
    customers: [balanceRow("Cust")],
    vendors: [balanceRow("Vend")],
  },
  payableAgingBuckets: [],
  payableAgingSummary: { current: 0, overdue: 0, over90: 0, total: 0, billCount: 0 },
  inventoryValuationReport: {
    activeProductCount: 0,
    lowStockCount: 0,
    reviewCount: 0,
    missingCostCount: 0,
    totalStockValueAed: 0,
    rows: [],
  },
  inventoryMovementReport: { rows: [], movementCount: 0, totalMovementValueAed: 0 },
  depreciationScheduleReport: {
    rows: [],
    periodDepreciationAed: 0,
    annualDepreciationAed: 0,
    readyToPostCount: 0,
    reviewCount: 0,
  },
  fixedAssetRegisterReport: {
    rows: [],
    byCategory: [],
    totalCost: 0,
    totalNetBookValue: 0,
    reviewCount: 0,
  },
};

describe("T-855 KPI strips are scoped to their own report", () => {
  it.each([
    ["customer-balances", true],
    ["ap-aging", true],
    ["vendor-balances", true],
    ["inventory-valuation", false],
    ["inventory-movement", false],
    ["depreciation-schedule", false],
    ["fixed-asset-register", false],
  ])("Balances tab, %s: AR/AP strip shown = %s", async (id, expected) => {
    await render(BalancesTab, id, balances);
    expect(shown("balances-kpi-strip")).toBe(expected);
  });

  const sales = {
    invoiceStatusReport: {
      invoiceValueAed: 1,
      activeInvoiceCount: 1,
      unpaidCount: 1,
      overdueOutstanding: 1,
      overdueBaseCurrency: "AED",
    },
    customerRevenue: [],
    productServiceSalesRows: [],
    productServiceTopShare: 0,
    receivableAgingRows: [],
    receivableAgingSummary: { current: 0, overdue: 0, over90: 0, total: 0 },
    statusSummary: [],
  };

  it.each([
    ["invoice-status", true],
    ["revenue-customer", true],
    ["ar-aging", false],
  ])("Sales tab, %s: Invoice Status strip shown = %s", async (id, expected) => {
    await render(SalesTab, id, sales);
    expect(shown("sales-kpi-strip")).toBe(expected);
  });

  it("Invoice Status links to collections and invoices instead of repeating their tables", async () => {
    await render(SalesTab, "invoice-status", sales);
    const hrefs = Array.from(
      container.querySelectorAll('[data-testid="invoice-status-links"] a')
    ).map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual(["/payment-chasing", "/invoices"]);
    expect(container.textContent).not.toContain("Proof");
  });

  const close = {
    monthEndCompletedChecks: 0,
    monthEndReviewChecks: [],
    monthEndChecklist: [],
    monthEndReadinessPercent: 0,
    auditTrailReport: {
      logCount: 0,
      highRiskCount: 0,
      postingActionCount: 0,
      userCount: 0,
      actionRows: [],
      entityRows: [],
      rows: [],
    },
    consolidatedStatementsReport: { rows: [] },
  };

  it.each([
    ["month-end-close-status", true],
    ["audit-trail", false],
    ["consolidated-statements", false],
  ])("Close tab, %s: Close readiness strip shown = %s", async (id, expected) => {
    await render(CloseTab, id, close);
    expect(shown("close-kpi-strip")).toBe(expected);
  });
});
