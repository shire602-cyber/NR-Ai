// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DashboardStats } from "../../client/src/pages/dashboard/types";
import {
  useCustomerDashboardModel,
  type DashboardModel,
} from "../../client/src/pages/dashboard/useCustomerDashboardModel";

const { recordedUrls, statsFixture, apiRequestMock } = vi.hoisted(() => {
  const recordedUrls: string[] = [];
  const statsFixture = {
    asOf: "2026-04-15",
    period: {
      preset: "month" as const,
      from: "2026-04-01",
      to: "2026-04-15",
      label: "This month",
    },
    revenue: 10000,
    expenses: 4000,
    netProfit: 6000,
    margin: 60,
    changes: {
      vsPrior: { revenue: 10, expenses: -5, netProfit: 20 },
      vsPriorYear: { revenue: null, expenses: null, netProfit: null },
    },
    topExpenseCategories: [
      { name: "Office Rent", nameAr: "إيجار المكتب", value: 2500, accountId: "acc-rent" },
      { name: "Utilities", nameAr: null, value: 1500, accountId: "acc-util" },
    ],
    monthlyTrends: [
      {
        key: "2026-03",
        month: "Mar",
        revenue: 8000,
        otherIncome: 0,
        expenses: 3500,
        netProfit: 4500,
      },
      {
        key: "2026-04",
        month: "Apr",
        revenue: 10000,
        otherIncome: 0,
        expenses: 4000,
        netProfit: 6000,
      },
    ],
  } as unknown as DashboardStats;

  const apiRequestMock = vi.fn(async (_method: string, url: string) => {
    recordedUrls.push(url);
    if (url.includes("/dashboard/stats")) {
      return statsFixture;
    }
    return [];
  });

  return { recordedUrls, statsFixture, apiRequestMock };
});

vi.mock("@/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({
    companyId: "co-1",
    company: { name: "Test" },
  }),
}));

vi.mock("@/lib/queryClient", () => ({
  apiRequest: apiRequestMock,
}));

vi.mock("@/lib/i18n", () => ({
  useTranslation: () => ({
    t: {
      netProfitThisMonth: "Net Profit · This Month",
      "dashboard.modelNetProfit": "Net Profit",
      "dashboard.modelThisQuarter": "This Quarter",
      "dashboard.modelYearToDate": "Year to Date",
      "dashboard.modelCustomPeriod": "Custom Period",
    },
    locale: "en",
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("useCustomerDashboardModel stats reuse", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    recordedUrls.length = 0;
    apiRequestMock.mockClear();
    queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
          queryFn: ({ queryKey }) => apiRequestMock("GET", queryKey.join("/")),
        },
      },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    queryClient.clear();
    container.remove();
  });

  it("reuses dashboard/stats for expenses and monthly trends", async () => {
    let model: DashboardModel | undefined;

    function Probe() {
      model = useCustomerDashboardModel();
      return null;
    }

    await act(async () => {
      root.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(Probe))
      );
    });

    await vi.waitFor(
      () => {
        expect(model?.stats).toBeDefined();
        expect(model?.statsLoading).toBe(false);
      },
      { timeout: 5000 }
    );

    expect(recordedUrls.some((url) => url.includes("/dashboard/stats"))).toBe(true);
    expect(recordedUrls.some((url) => url.includes("dashboard/expense-breakdown"))).toBe(false);
    expect(recordedUrls.some((url) => url.includes("dashboard/monthly-trends"))).toBe(false);

    expect(model?.expenseData).toEqual(statsFixture.topExpenseCategories);
    expect(model?.monthlyTrends).toEqual(statsFixture.monthlyTrends);
    expect(model?.expenseLoading).toBe(false);
    expect(model?.trendsLoading).toBe(false);
  });
});
