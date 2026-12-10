// @vitest-environment jsdom
/**
 * SP-REP07: Insights > Budget vs actual uses plan name and dates carried on
 * /api/analytics/budget-vs-actual rows so customers and admins start the comparison
 * request immediately without waiting on /api/budget-plans/:id/variance.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { uaeToday } from "../../shared/uae-date";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.setConfig({ testTimeout: 30_000 });

const CID = "22222222-2222-4222-8222-222222222222";
const BUDGET_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const YEAR = Number(uaeToday().slice(0, 4));
const START_DATE = `${YEAR}-01-01`;
const END_DATE = `${YEAR}-12-31`;

const ROWS_URL = `/api/analytics/budget-vs-actual?companyId=${CID}&year=${YEAR}&month=all`;
const VARIANCE_URL = `/api/budget-plans/${BUDGET_ID}/variance`;
const COMPARISON_URL =
  `/api/companies/${CID}/reports/comparison` +
  `?from=${START_DATE}&to=${END_DATE}&compareTo=budget&budgetId=${BUDGET_ID}`;

const BASE_ROW = {
  budgetId: BUDGET_ID,
  lineId: "line-1",
  accountName: "Sales",
  accountNameAr: null,
  category: "Sales",
  budgeted: 1000,
  actual: 1200,
  variance: 200,
  variancePercent: 20,
  favourable: true,
};

const COMPARISON_BODY = {
  metrics: [
    {
      metric: "Total Revenue",
      current: 1200,
      previous: 1000,
      change: 200,
      changePercent: 20,
    },
  ],
};

const fixtures: Record<string, unknown> = {};
const failing = new Map<string, number>();
let requestedUrls: string[] = [];
let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let defaultOptions: ReturnType<QueryClient["getDefaultOptions"]>;

const fetchFixture = async (input: RequestInfo | URL, _init?: RequestInit) => {
  const url = String(input);
  requestedUrls.push(url);
  const failure = failing.get(url);
  if (failure) return Response.json({ message: "Error injected" }, { status: failure });
  return Response.json(fixtures[url] ?? []);
};

beforeAll(async () => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  const { loadLocale } = await import("../../client/src/lib/i18n");
  await loadLocale("en");
  ({ queryClient: qc } = await import("../../client/src/lib/queryClient"));
  defaultOptions = qc.getDefaultOptions();
});

beforeEach(() => {
  window.localStorage.clear();
  requestedUrls = [];
  failing.clear();
  for (const key of Object.keys(fixtures)) delete fixtures[key];
  vi.stubGlobal("fetch", vi.fn(fetchFixture));
  qc.clear();
  qc.setDefaultOptions({
    queries: { ...defaultOptions.queries, retry: false, staleTime: Infinity },
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  qc.clear();
  qc.setDefaultOptions(defaultOptions);
  vi.unstubAllGlobals();
  container.remove();
});

async function settle() {
  for (let i = 0; i < 8; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
  }
}

async function renderBudgetView() {
  const { default: BudgetView } =
    await import("../../client/src/pages/reports/insights/BudgetView");
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(BudgetView, { companyId: CID })
      )
    );
  });
  await settle();
}

const q = (id: string) => container.querySelector(`[data-testid="${id}"]`);

describe("BudgetView plan span loading", () => {
  it("skips variance and starts comparison immediately when rows carry plan span", async () => {
    fixtures[ROWS_URL] = [
      {
        ...BASE_ROW,
        budgetName: "FY Operating Plan",
        budgetStartDate: START_DATE,
        budgetEndDate: END_DATE,
      },
    ];
    fixtures[COMPARISON_URL] = COMPARISON_BODY;

    await renderBudgetView();

    const varianceCalls = requestedUrls.filter((u) => u.includes("/variance"));
    expect(varianceCalls).toHaveLength(0);
    expect(requestedUrls).toEqual([ROWS_URL, COMPARISON_URL]);
    expect(container.textContent).toContain("FY Operating Plan");
    expect(q("insights-budget-detail-error")).toBeNull();
  });

  it("requests variance first and waits for dates when rows omit plan span", async () => {
    fixtures[ROWS_URL] = [BASE_ROW];
    fixtures[COMPARISON_URL] = COMPARISON_BODY;

    let resolveVariance!: (value: Response) => void;
    const variancePending = new Promise<Response>((resolve) => {
      resolveVariance = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === VARIANCE_URL) {
          requestedUrls.push(url);
          return variancePending;
        }
        return fetchFixture(input, init);
      })
    );

    await renderBudgetView();

    expect(requestedUrls.filter((u) => u === VARIANCE_URL)).toHaveLength(1);
    expect(requestedUrls.filter((u) => u.includes("/reports/comparison"))).toHaveLength(0);

    await act(async () => {
      resolveVariance(
        Response.json({
          budget: {
            id: BUDGET_ID,
            name: "Legacy Plan",
            startDate: START_DATE,
            endDate: END_DATE,
          },
        })
      );
    });
    await settle();

    expect(requestedUrls).toEqual([ROWS_URL, VARIANCE_URL, COMPARISON_URL]);
    expect(container.textContent).toContain("Legacy Plan");
  });

  it("shows the detail error banner when rows omit plan span and variance fails", async () => {
    fixtures[ROWS_URL] = [BASE_ROW];
    failing.set(VARIANCE_URL, 403);

    await renderBudgetView();

    expect(requestedUrls.filter((u) => u === VARIANCE_URL)).toHaveLength(1);
    expect(requestedUrls.filter((u) => u.includes("/reports/comparison"))).toHaveLength(0);
    expect(q("insights-budget-detail-error")).not.toBeNull();
  });

  it("makes neither a variance nor a comparison request when rows are empty", async () => {
    fixtures[ROWS_URL] = [];

    await renderBudgetView();

    expect(requestedUrls).toEqual([ROWS_URL]);
    expect(requestedUrls.filter((u) => u.includes("/variance"))).toHaveLength(0);
    expect(requestedUrls.filter((u) => u.includes("/reports/comparison"))).toHaveLength(0);
    expect(q("insights-budget-empty")).not.toBeNull();
  });
});
