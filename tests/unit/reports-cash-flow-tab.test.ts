// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import {
  reportCatalog,
  reportHref,
  reportsHref,
  reportTabs,
} from "../../client/src/lib/reportCatalog";
import { CashFlowStatementView } from "../../client/src/components/reports/CashFlowStatementView";
import {
  isCashFlowEmpty,
  prepareCashFlowExport,
  type CashFlowData,
} from "../../client/src/components/reports/cashFlowExport";
import CashFlowTab from "../../client/src/pages/reports/tabs/CashFlowTab";
import { ReportsPageContext, type ReportsPageState } from "../../client/src/pages/reports/context";

const sampleCashFlow: CashFlowData = {
  startDate: "2026-01-01T00:00:00.000Z",
  endDate: "2026-03-31T23:59:59.999Z",
  operating: {
    total: 15000,
    breakdown: [
      {
        accountId: "acc-op-1",
        accountCode: "4010",
        accountName: "Operating Receipts",
        accountNameAr: "مقبوضات تشغيلية",
        amount: 15000,
      },
    ],
  },
  investing: {
    total: -4000,
    breakdown: [
      {
        accountId: "acc-inv-1",
        accountCode: "1510",
        accountName: "Equipment Purchase",
        accountNameAr: "شراء معدات",
        amount: -4000,
      },
    ],
  },
  financing: {
    total: 2000,
    breakdown: [
      {
        accountId: "acc-fin-1",
        accountCode: "3010",
        accountName: "Owner Capital",
        accountNameAr: "رأس مال المالك",
        amount: 2000,
      },
    ],
  },
  fxEffect: {
    total: 350.5,
    breakdown: [
      {
        accountId: "acc-fx-1",
        accountCode: "1020",
        accountName: "USD Bank Revaluation",
        amount: 350.5,
      },
    ],
  },
  nonCashTransactions: [
    {
      entryId: "je-nc-1",
      entryNumber: "JE-0042",
      date: "2026-02-15",
      memo: "Equipment acquired on credit",
      amount: 12000,
    },
  ],
  netCashChange: 13350.5,
  openingCash: 10000,
  closingCash: 23350.5,
  cashProof: { isBalanced: true, difference: 0 },
};

const emptyCashFlow: CashFlowData = {
  startDate: "2026-04-01T00:00:00.000Z",
  endDate: "2026-04-30T23:59:59.999Z",
  operating: { total: 0, breakdown: [] },
  investing: { total: 0, breakdown: [] },
  financing: { total: 0, breakdown: [] },
  fxEffect: { total: 0, breakdown: [] },
  nonCashTransactions: [],
  netCashChange: 0,
  openingCash: 0,
  closingCash: 0,
  cashProof: { isBalanced: true, difference: 0 },
};

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  await loadLocale("en");
  await loadLocale("ar");
}, 120_000);

function makeContext(overrides: Partial<ReportsPageState> = {}): ReportsPageState {
  return {
    cashFlowStartDate: "2026-01-01",
    cashFlowEndDate: "2026-03-31",
    cashFlowReport: undefined,
    cfFetchStatus: "idle",
    dateRange: {
      from: new Date(2026, 0, 1),
      to: new Date(2026, 2, 31),
    },
    selectedCompany: { id: "co-1", baseCurrency: "AED" } as ReportsPageState["selectedCompany"],
    reportLoadErrors: { pl: null, bs: null, cf: null, vat: null, tb: null },
    ...overrides,
  } as ReportsPageState;
}

describe("Reports Cash Flow tab (T-850)", () => {
  it("maps the cash-flow catalogue entry to tab 'cf' with no /financial-statements href", () => {
    expect(reportTabs).toContain("cf");
    expect(reportTabs.indexOf("cf")).toBe(reportTabs.indexOf("bs") + 1);

    const entries = reportCatalog.filter((item) => item.id === "cash-flow");
    expect(entries).toHaveLength(1);
    const entry = entries[0]!;
    expect(entry.tab).toBe("cf");
    expect(entry.href).toBeUndefined();
    expect(reportHref(entry)).toBe("/reports?tab=cf&report=cash-flow");
    expect(reportsHref({ tab: entry.tab, reportId: entry.id })).toBe(
      "/reports?tab=cf&report=cash-flow"
    );
  });

  it("prepares Cash Flow export sheets with FX effect, closing cash and detail rows", () => {
    const sheets = prepareCashFlowExport(sampleCashFlow, "AED");
    expect(sheets.map((s) => s.sheetName)).toEqual(["Cash Flow Statement", "Cash Flow Detail"]);

    const summary = sheets[0]!;
    expect(summary.columns).toContainEqual(
      expect.objectContaining({ key: "amount", header: "Amount (AED)" })
    );
    expect(summary.rows).toContainEqual({ metric: "Opening cash", amount: 10000 });
    expect(summary.rows).toContainEqual({
      metric: "Net operating cash flow",
      amount: "15000.00",
    });
    expect(summary.rows).toContainEqual({
      metric: "Net investing cash flow",
      amount: "-4000.00",
    });
    expect(summary.rows).toContainEqual({
      metric: "Net financing cash flow",
      amount: "2000.00",
    });
    expect(summary.rows).toContainEqual({
      metric: "Effect of exchange-rate changes on cash",
      amount: "350.50",
    });
    expect(summary.rows).toContainEqual({ metric: "Net cash change", amount: "13350.50" });
    expect(summary.rows).toContainEqual({ metric: "Closing cash", amount: 23350.5 });

    const detail = sheets[1]!;
    expect(detail.rows).toEqual([
      {
        activity: "Operating",
        accountCode: "4010",
        accountName: "Operating Receipts",
        amount: "15000.00",
      },
      {
        activity: "Investing",
        accountCode: "1510",
        accountName: "Equipment Purchase",
        amount: "-4000.00",
      },
      {
        activity: "Financing",
        accountCode: "3010",
        accountName: "Owner Capital",
        amount: "2000.00",
      },
    ]);
  });

  it("renders summary, FX effect, non-cash card and cash-proof warning in CashFlowStatementView", async () => {
    const priorLocale = useI18n.getState().locale;
    useI18n.setState({ locale: "en" });
    const node = document.createElement("div");
    const root = createRoot(node);

    try {
      await act(async () => {
        root.render(
          createElement(CashFlowStatementView, {
            data: sampleCashFlow,
            currency: "AED",
            locale: "en",
          })
        );
      });

      expect(node.querySelector('[data-testid="cash-flow-summary"]')).not.toBeNull();
      expect(node.querySelector('[data-testid="cash-flow-fx-effect"]')).not.toBeNull();
      expect(node.querySelector('[data-testid="cash-flow-fx-effect"]')?.textContent).toContain(
        "350.50"
      );
      expect(node.querySelector('[data-testid="cash-flow-non-cash"]')).not.toBeNull();
      expect(node.querySelector('[data-testid="cash-flow-non-cash"]')?.textContent).toContain(
        "JE-0042"
      );
      expect(node.querySelector('[data-testid="cash-flow-non-cash"]')?.textContent).toContain(
        "Equipment acquired on credit"
      );
      expect(node.querySelector('[role="alert"]')).toBeNull();

      // When cashProof.isBalanced is false, render the does-not-reconcile alert warning.
      await act(async () => {
        root.render(
          createElement(CashFlowStatementView, {
            data: {
              ...sampleCashFlow,
              fxEffect: { total: 0, breakdown: [] },
              nonCashTransactions: [],
              cashProof: { isBalanced: false, difference: 125.75 },
            },
            currency: "AED",
            locale: "en",
          })
        );
      });

      expect(node.querySelector('[data-testid="cash-flow-fx-effect"]')).toBeNull();
      expect(node.querySelector('[data-testid="cash-flow-non-cash"]')).toBeNull();
      const alert = node.querySelector('[role="alert"]');
      expect(alert).not.toBeNull();
      expect(alert?.textContent).toContain("125.75");
    } finally {
      await act(async () => root.unmount());
      useI18n.setState({ locale: priorLocale });
    }
  });

  it("renders empty, error with Retry, and stale states in the Reports CashFlowTab", async () => {
    expect(isCashFlowEmpty(emptyCashFlow)).toBe(true);
    expect(isCashFlowEmpty(sampleCashFlow)).toBe(false);
    expect(
      isCashFlowEmpty({
        ...emptyCashFlow,
        cashProof: { isBalanced: false, difference: 10 },
      })
    ).toBe(false);

    const priorLocale = useI18n.getState().locale;
    useI18n.setState({ locale: "en" });
    const node = document.createElement("div");
    const root = createRoot(node);

    try {
      // Empty period shows an empty state instead of zeros.
      await act(async () => {
        root.render(
          createElement(
            ReportsPageContext.Provider,
            { value: makeContext({ cashFlowReport: emptyCashFlow }) },
            createElement(CashFlowTab)
          )
        );
      });
      expect(node.querySelector('[data-testid="cash-flow-empty"]')).not.toBeNull();
      expect(node.querySelector('[data-testid="cash-flow-summary"]')).toBeNull();

      // Failed first load shows error + Retry.
      const retry = vi.fn();
      await act(async () => {
        root.render(
          createElement(
            ReportsPageContext.Provider,
            {
              value: makeContext({
                cashFlowReport: undefined,
                cfFetchStatus: "idle",
                reportLoadErrors: {
                  pl: null,
                  bs: null,
                  cf: { error: new Error("Failed"), retry },
                  vat: null,
                  tb: null,
                },
              }),
            },
            createElement(CashFlowTab)
          )
        );
      });
      const loadError = node.querySelector('[data-testid="report-cf-load-error"]');
      expect(loadError).not.toBeNull();
      const retryButton = loadError?.querySelector("button");
      expect(retryButton).not.toBeNull();
      await act(async () => retryButton?.click());
      expect(retry).toHaveBeenCalledTimes(1);

      // Failed refresh with cached data keeps data mounted with stale refresh error notice.
      await act(async () => {
        root.render(
          createElement(
            ReportsPageContext.Provider,
            {
              value: makeContext({
                cashFlowReport: sampleCashFlow,
                cfFetchStatus: "idle",
                reportLoadErrors: {
                  pl: null,
                  bs: null,
                  cf: { error: new Error("Refresh failed"), retry },
                  vat: null,
                  tb: null,
                },
              }),
            },
            createElement(CashFlowTab)
          )
        );
      });
      expect(node.querySelector('[data-testid="report-cf-refresh-error"]')).not.toBeNull();
      expect(node.querySelector('[data-testid="cash-flow-summary"]')).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      useI18n.setState({ locale: priorLocale });
    }
  });

  it("treats a zero net-income line as empty unless cash balances or net income are non-zero", () => {
    const serverZeroNetIncomeCashFlow: CashFlowData = {
      ...emptyCashFlow,
      operating: {
        total: 0,
        breakdown: [
          {
            accountId: "net-income",
            accountCode: "",
            accountName: "Net income",
            amount: 0,
          },
        ],
      },
      openingCash: 0,
      closingCash: 0,
    };

    expect(isCashFlowEmpty(serverZeroNetIncomeCashFlow)).toBe(true);
    expect(
      isCashFlowEmpty({
        ...serverZeroNetIncomeCashFlow,
        openingCash: 500,
        closingCash: 500,
      })
    ).toBe(false);
    expect(
      isCashFlowEmpty({
        ...serverZeroNetIncomeCashFlow,
        operating: {
          total: 0,
          breakdown: [
            {
              accountId: "net-income",
              accountCode: "",
              accountName: "Net income",
              amount: 125,
            },
          ],
        },
      })
    ).toBe(false);
  });
});
