// @vitest-environment jsdom
/**
 * T-915 + T-970: simpler firm Command Centre (5-link Practice strip, 3 tabs with no
 * comparison tab) and period-over-period delta cards on Firm Analytics.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { formatMessage, loadFirmNamespaces, translateNow } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";
import { PracticeNav } from "../../client/src/components/firm/PracticeNav";
import {
  COMMAND_CENTRE_TABS,
  resolveCommandCentreTab,
} from "../../client/src/components/firm/commandCentreTabs";
import FirmCommandCenter from "../../client/src/pages/FirmCommandCenter";
import FirmAnalytics from "../../client/src/pages/firm/FirmAnalytics";

vi.mock("../../client/src/pages/firm/PracticePlanTab", () => ({
  PracticePlanTab: () => null,
  default: () => null,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const defaults = queryClient.getDefaultOptions();

interface ComparisonFixture {
  granularity: "month" | "quarter";
  current: {
    start: string;
    end: string;
    revenue: number | null;
    revenueUnknownCount: number;
    receipts: number;
    invoices: number;
  };
  previous: {
    start: string;
    end: string;
    revenue: number | null;
    revenueUnknownCount: number;
    receipts: number;
    invoices: number;
  };
  deltas: {
    revenuePct: number | null;
    receiptsPct: number;
    invoicesPct: number;
  };
}

let host: HTMLDivElement | null = null;
let root: Root | null = null;

beforeAll(async () => {
  HTMLElement.prototype.scrollIntoView = vi.fn();
  await Promise.all([loadFirmNamespaces("en"), loadFirmNamespaces("ar")]);
});

afterEach(async () => {
  if (root) {
    await act(async () => root!.unmount());
  }
  host?.remove();
  host = null;
  root = null;
  queryClient.clear();
  queryClient.setDefaultOptions(defaults);
  vi.unstubAllGlobals();
});

async function flush() {
  for (let i = 0; i < 10; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
}

async function mountWithRouter(element: ReturnType<typeof createElement>, path: string) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const loc = memoryLocation({ path });
  await act(async () => {
    root!.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(Router, { hook: loc.hook, searchHook: loc.searchHook }, element)
      )
    );
  });
  await flush();
}

function stubAnalyticsQueries(
  comparison: ComparisonFixture | "error" | (() => ComparisonFixture | "error")
) {
  queryClient.setDefaultOptions({
    ...defaults,
    queries: {
      ...defaults.queries,
      retry: false,
      queryFn: async ({ queryKey }) => {
        const path = String(queryKey[0]);
        if (path === "/api/firm/analytics/revenue") {
          return {
            totalMRR: 15000,
            revenueByClient: [],
            revenueGrowthPercent: 0,
            avgRevenuePerClient: 5000,
          };
        }
        if (path === "/api/firm/analytics/utilization") {
          return {
            staffCount: 2,
            clientsPerStaff: 1.5,
            avgClientsPerAdmin: 3,
            totalClients: 3,
          };
        }
        if (path === "/api/firm/analytics/client-health-summary") {
          return {
            healthDistribution: { healthy: 2, attention: 1, critical: 0 },
            topIssues: [],
          };
        }
        return {};
      },
    },
  });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : String(input);
      if (url.includes("/api/firm/command-center/metrics/comparison?granularity=month")) {
        const next = typeof comparison === "function" ? comparison() : comparison;
        if (next === "error") {
          return new Response(JSON.stringify({ message: "Server error" }), {
            status: 500,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify(next), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    })
  );
}

describe("PracticeNav links", () => {
  it("renders the five kept links in order and does not link /firm/bulk", async () => {
    await mountWithRouter(createElement(PracticeNav), "/firm/command-center");
    const hrefs = [...host!.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual([
      "/firm/command-center",
      "/firm/analytics",
      "/firm/pipeline",
      "/firm/value-ops",
      "/firm/einvoicing-appointments",
    ]);
    expect(host!.querySelector('a[href="/firm/bulk"]')).toBeNull();
  });
});

describe("Command Centre tabs", () => {
  it("exposes only clients, alerts and plan and falls back from comparison to clients", () => {
    expect(COMMAND_CENTRE_TABS).toEqual(["clients", "alerts", "plan"]);
    expect(resolveCommandCentreTab("comparison")).toBe("clients");
  });

  it("renders no comparison tab trigger on FirmCommandCenter", async () => {
    queryClient.setDefaultOptions({
      ...defaults,
      queries: {
        ...defaults.queries,
        retry: false,
        queryFn: async () => ({}),
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      })
    );

    await mountWithRouter(createElement(FirmCommandCenter), "/firm/command-center");
    const tabIds = [...host!.querySelectorAll('[role="tab"]')].map((tab) =>
      tab.getAttribute("id")?.split("trigger-").pop()
    );
    expect(tabIds).toEqual(["clients", "alerts", "plan"]);
    expect(tabIds).not.toContain("comparison");
  });
});

describe("FirmAnalytics period-over-period delta cards", () => {
  it("shows current figures, server percentages and prior-period context when prior data exists", async () => {
    stubAnalyticsQueries({
      granularity: "month",
      current: {
        start: "2026-11-01",
        end: "2026-11-30",
        revenue: 12000,
        revenueUnknownCount: 0,
        receipts: 30,
        invoices: 18,
      },
      previous: {
        start: "2026-10-01",
        end: "2026-10-31",
        revenue: 10000,
        revenueUnknownCount: 0,
        receipts: 40,
        invoices: 15,
      },
      deltas: {
        revenuePct: 20,
        receiptsPct: -25,
        invoicesPct: 20,
      },
    });

    await mountWithRouter(createElement(FirmAnalytics), "/firm/analytics");

    const revenueCard = document.querySelector('[data-testid="analytics-period-revenue"]');
    const receiptsCard = document.querySelector('[data-testid="analytics-period-receipts"]');
    const invoicesCard = document.querySelector('[data-testid="analytics-period-invoices"]');

    expect(document.body.textContent).toContain("This month to date");
    expect(revenueCard?.textContent).toContain("Revenue (ex-VAT)");
    expect(revenueCard?.textContent).toContain("12,000.00");
    expect(revenueCard?.textContent).toContain("+20%");
    expect(revenueCard?.textContent).toContain("vs the whole of last month");

    expect(receiptsCard?.textContent).toContain("Receipts");
    expect(receiptsCard?.textContent).toContain("30");
    expect(receiptsCard?.textContent).toContain("-25%");
    expect(receiptsCard?.textContent).toContain("vs the whole of last month");

    expect(invoicesCard?.textContent).toContain("Invoices");
    expect(invoicesCard?.textContent).toContain("18");
    expect(invoicesCard?.textContent).toContain("+20%");
    expect(invoicesCard?.textContent).toContain("vs the whole of last month");
  });

  it("hides percentages and shows no-prior hint when prior period figures are zero", async () => {
    stubAnalyticsQueries({
      granularity: "month",
      current: {
        start: "2026-11-01",
        end: "2026-11-30",
        revenue: 5000,
        revenueUnknownCount: 0,
        receipts: 12,
        invoices: 7,
      },
      previous: {
        start: "2026-10-01",
        end: "2026-10-31",
        revenue: 0,
        revenueUnknownCount: 0,
        receipts: 0,
        invoices: 0,
      },
      deltas: {
        revenuePct: 100,
        receiptsPct: 100,
        invoicesPct: 0,
      },
    });

    await mountWithRouter(createElement(FirmAnalytics), "/firm/analytics");

    const text = document.body.textContent ?? "";
    expect(text).toContain("5,000.00");
    expect(text).toContain("12");
    expect(text).toContain("7");
    expect(text).toContain("No earlier period to compare yet");
    expect(text).not.toContain("%");
    expect(text).not.toContain("Infinity");
    expect(text).not.toContain("NaN");
    expect(text).not.toContain("100%");
    expect(text).not.toContain("0%");
  });

  it("shows no percentage on the revenue card when previous revenue is null", async () => {
    stubAnalyticsQueries({
      granularity: "month",
      current: {
        start: "2026-11-01",
        end: "2026-11-30",
        revenue: 8500,
        revenueUnknownCount: 0,
        receipts: 15,
        invoices: 10,
      },
      previous: {
        start: "2026-10-01",
        end: "2026-10-31",
        revenue: null,
        revenueUnknownCount: 1,
        receipts: 10,
        invoices: 10,
      },
      deltas: {
        revenuePct: null,
        receiptsPct: 50,
        invoicesPct: 0,
      },
    });

    await mountWithRouter(createElement(FirmAnalytics), "/firm/analytics");

    const revenueCard = document.querySelector('[data-testid="analytics-period-revenue"]');
    const receiptsCard = document.querySelector('[data-testid="analytics-period-receipts"]');
    const invoicesCard = document.querySelector('[data-testid="analytics-period-invoices"]');

    expect(revenueCard?.textContent).toContain("8,500.00");
    expect(revenueCard?.textContent).not.toContain("No earlier period to compare yet");
    expect(revenueCard?.textContent).not.toContain("%");

    expect(receiptsCard?.textContent).toContain("+50%");
    expect(invoicesCard?.textContent).toContain("0%");
  });

  it("renders analytics-comparison-error when the comparison endpoint fails", async () => {
    stubAnalyticsQueries("error");

    await mountWithRouter(createElement(FirmAnalytics), "/firm/analytics");

    expect(document.querySelector('[data-testid="analytics-comparison-error"]')).not.toBeNull();
    expect(document.body.textContent).toContain("Monthly recurring revenue");
  });

  it("revenue card is labelled ex-VAT and shows the basis and the partial-count note", async () => {
    stubAnalyticsQueries({
      granularity: "month",
      current: {
        start: "2026-11-01",
        end: "2026-11-30",
        revenue: 12000,
        revenueUnknownCount: 2,
        receipts: 30,
        invoices: 18,
      },
      previous: {
        start: "2026-10-01",
        end: "2026-10-31",
        revenue: 10000,
        revenueUnknownCount: 0,
        receipts: 40,
        invoices: 15,
      },
      deltas: {
        revenuePct: 20,
        receiptsPct: -25,
        invoicesPct: 20,
      },
    });

    await mountWithRouter(createElement(FirmAnalytics), "/firm/analytics");

    expect(document.body.textContent).toContain(translateNow("firmCommandCenter.revenueExVat"));
    const basis = document.querySelector('[data-testid="revenue-basis"]');
    expect(basis).not.toBeNull();
    expect(basis?.textContent).toContain(translateNow("firmCommandCenter.revenueBasis"));
    expect(basis?.textContent).toContain(
      formatMessage(translateNow("firmAr.partialNote"), { count: 2 })
    );
  });

  it("unknown revenue shows a dash and no no-prior hint", async () => {
    stubAnalyticsQueries({
      granularity: "month",
      current: {
        start: "2026-11-01",
        end: "2026-11-30",
        revenue: null,
        revenueUnknownCount: 1,
        receipts: 15,
        invoices: 10,
      },
      previous: {
        start: "2026-10-01",
        end: "2026-10-31",
        revenue: 100,
        revenueUnknownCount: 0,
        receipts: 10,
        invoices: 10,
      },
      deltas: {
        revenuePct: null,
        receiptsPct: 50,
        invoicesPct: 0,
      },
    });

    await mountWithRouter(createElement(FirmAnalytics), "/firm/analytics");

    const revenueCard = document.querySelector('[data-testid="analytics-period-revenue"]');
    expect(revenueCard?.textContent).toContain("—");
    expect(revenueCard?.textContent).not.toContain(translateNow("firmOps.analyticsPeriodNoPrior"));
    expect(revenueCard?.textContent).not.toContain("%");
  });

  it("a failed refresh keeps the cards and shows the stale notice", async () => {
    let failNext = false;
    const fixture: ComparisonFixture = {
      granularity: "month",
      current: {
        start: "2026-11-01",
        end: "2026-11-30",
        revenue: 12000,
        revenueUnknownCount: 0,
        receipts: 30,
        invoices: 18,
      },
      previous: {
        start: "2026-10-01",
        end: "2026-10-31",
        revenue: 10000,
        revenueUnknownCount: 0,
        receipts: 40,
        invoices: 15,
      },
      deltas: {
        revenuePct: 20,
        receiptsPct: -25,
        invoicesPct: 20,
      },
    };
    stubAnalyticsQueries(() => (failNext ? "error" : fixture));

    await mountWithRouter(createElement(FirmAnalytics), "/firm/analytics");
    expect(document.querySelector('[data-testid="analytics-period-revenue"]')).not.toBeNull();

    failNext = true;
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: ["/api/firm/command-center/metrics/comparison", "month"],
      });
    });
    await flush();

    expect(document.querySelector('[data-testid="analytics-period-revenue"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="analytics-comparison-error"]')).toBeNull();
    expect(document.querySelector('[data-testid="analytics-comparison-stale"]')).not.toBeNull();
  });
});
