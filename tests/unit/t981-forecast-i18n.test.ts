// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import enAnalytics from "../../client/src/locales/en/analytics.json";
import arAnalytics from "../../client/src/locales/ar/analytics.json";
import arPages from "../../client/src/locales/ar/pages.json";
import {
  byTestId,
  COMPANY_ID,
  flush,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  setFixtures,
  unmountPage,
} from "./helpers/form-harness";
import CashFlowForecast from "../../client/src/pages/CashFlowForecast";
import Feedback from "../../client/src/pages/Feedback";
import CashFlowView from "../../client/src/pages/reports/insights/CashFlowView";

vi.mock("../../client/src/lib/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../client/src/lib/i18n")>();
  const analytics = (await import("../../client/src/locales/ar/analytics.json")).default;
  const common = (await import("../../client/src/locales/ar/common.json")).default;
  const finance = (await import("../../client/src/locales/ar/financeViews.json")).default;
  const firm = (await import("../../client/src/locales/ar/firm.json")).default;
  const pageLabels = (await import("../../client/src/locales/ar/pageLabels.json")).default;
  const pages = (await import("../../client/src/locales/ar/pages.json")).default;
  const shell = (await import("../../client/src/locales/ar/shell.json")).default;
  const toasts = (await import("../../client/src/locales/ar/toasts.json")).default;
  const dict = {
    ...analytics,
    ...common,
    ...finance,
    ...firm,
    ...pageLabels,
    ...pages,
    ...shell,
    ...toasts,
  } as Record<string, string>;
  return { ...actual, useTranslation: () => ({ t: dict, locale: "ar" }) };
});
vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());

const FORECAST_URL = `/api/companies/${COMPANY_ID}/cashflow/forecast?days=90&scenario=base&delayReceiptsDays=0`;
const ITEMS_PATH = `/api/companies/${COMPANY_ID}/cashflow/items`;
const HISTORY_PATH = `/api/companies/${COMPANY_ID}/cashflow/history?months=6`;

describe("T-981: cash-flow forecast, feedback eyebrow, and insights link i18n", () => {
  afterEach(async () => {
    await unmountPage();
    resetHarness();
    vi.unstubAllGlobals();
  });

  it("renders CashFlowForecast strings from the Arabic analytics catalog with no English moved copy", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    setFixtures({
      [FORECAST_URL]: {
        currentBalance: 5000,
        projections: [
          {
            week: 1,
            weekStart: "2026-01-01",
            weekEnd: "2026-01-07",
            expectedInflows: 1000,
            expectedOutflows: 500,
            projectedBalance: 5500,
          },
        ],
        insights: ["Warning: projected balance is low"],
        items: [
          {
            kind: "what_if",
            date: "2026-02-05",
            amount: -200,
            description: "Equipment purchase",
          },
        ],
        assumptions: [],
        insufficientData: false,
        scenario: "base",
        summary: { receivablesOverdue: 0, minProjectedBalance: 5000, projectedShortfall: 0 },
      },
      [ITEMS_PATH]: [
        {
          id: "item-1",
          kind: "loan_repayment",
          description: "Bank loan",
          amount: 1000,
          dueDate: "2026-02-01",
          repeatMonths: 1,
          occurrences: 6,
        },
      ],
      [HISTORY_PATH]: [],
    });

    await renderPage(CashFlowForecast);
    await flush(30);

    const removeBtn = byTestId("button-remove-forecast-item-item-1");
    expect(removeBtn).not.toBeNull();
    expect(removeBtn!.textContent).toBe(arAnalytics["analytics.cashFlowForecast.remove"]);

    const text = document.body.textContent ?? "";
    expect(text).toContain(arAnalytics["analytics.cashFlowForecast.pageDescription"]);
    expect(text).toContain(arAnalytics["analytics.cashFlowForecast.scheduledItemsTitle"]);
    expect(text).toContain(arAnalytics["analytics.cashFlowForecast.kindLoanRepayment"]);
    expect(text).toContain(arAnalytics["analytics.cashFlowForecast.kindWhatIf"]);
    expect(text).toContain(arAnalytics["analytics.cashFlowForecast.forecastNotesTitle"]);
    expect(text).toContain(arAnalytics["analytics.cashFlowForecast.badgeRisk"]);
    expect(text).toContain(arAnalytics["analytics.cashFlowForecast.projectedInflows"]);
    expect(text).toContain(arAnalytics["analytics.cashFlowForecast.projectedOutflows"]);
    expect(text).toContain(
      arAnalytics["analytics.cashFlowForecast.weeklyProjectionsDescription"].replace("{days}", "90")
    );

    expect(text).not.toContain(enAnalytics["analytics.cashFlowForecast.remove"]);
    expect(text).not.toContain(enAnalytics["analytics.cashFlowForecast.whatIfTitle"]);
    expect(text).not.toContain(enAnalytics["analytics.cashFlowForecast.scheduledItemsTitle"]);
    expect(text).not.toContain(enAnalytics["analytics.cashFlowForecast.projectedInflows"]);
    expect(text).not.toContain(enAnalytics["analytics.cashFlowForecast.forecastNotesTitle"]);
    expect(text).not.toContain(enAnalytics["analytics.cashFlowForecast.week"]);
  });

  it("renders Feedback page eyebrow from pages.eyebrowWorkspace in Arabic mode", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    setFixtures({ "/api/feedback": [] });

    await renderPage(Feedback);
    await flush(30);

    const eyebrow = document.querySelector(".eyebrow");
    expect(eyebrow).not.toBeNull();
    expect(eyebrow!.textContent).toBe(arPages["pages.eyebrowWorkspace"]);
    expect(eyebrow!.textContent).not.toBe("Workspace");
  });

  it("renders the Insights cash-flow link to /cashflow-forecast with Arabic catalog text", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    setFixtures({
      [`/api/companies/${COMPANY_ID}/reports/cash-flow`]: {
        openingCash: 0,
        closingCash: 0,
        netCashChange: 0,
        operating: { total: 0 },
        investing: { total: 0 },
        financing: { total: 0 },
      },
      [`/api/reports/${COMPANY_ID}/cash-flow/month`]: [],
    });

    await renderPage(CashFlowView, { companyId: COMPANY_ID });
    await flush(30);

    const link = byTestId("insights-see-full-forecast") as HTMLAnchorElement | null;
    expect(link).not.toBeNull();
    expect(link!.tagName).toBe("A");
    expect(link!.getAttribute("href")).toBe("/cashflow-forecast");
    expect(link!.textContent).toBe(arAnalytics["analytics.seeFullForecast"]);
  });
});
