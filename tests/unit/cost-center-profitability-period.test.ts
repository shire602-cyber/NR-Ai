// @vitest-environment jsdom
/**
 * T-051: the cost center P&L is a period report. The page asks for a period (the company's
 * financial year to date by default), puts it in the query key and URL, and shows it in the
 * section heading in English and Arabic; the Excel export carries it as its first row.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import CostCenters from "../../client/src/pages/CostCenters";
import { loadLocale, t, useI18n } from "../../client/src/lib/i18n";
import { prepareCostCenterProfitabilityForExport } from "../../client/src/lib/export";
import { fiscalYearToDate } from "../../client/src/lib/fiscal-year";
import { uaeTodayAsLocalDate } from "../../client/src/lib/uae-calendar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let companyNow: { fiscalYearStartMonth: number } | null = null;
vi.mock("../../client/src/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({ companyId: "c1", company: companyNow, isLoading: false }),
}));
vi.mock("../../client/src/hooks/useSubscription", () => ({
  useSubscription: () => ({ canAccess: () => true, getRequiredTier: () => "professional" }),
}));

const REGISTER = "/api/companies/c1/cost-centers";
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const emptyReport = {
  periodStart: null,
  periodEnd: null,
  costCenters: [],
  totals: {
    costCenterCount: 1,
    activeCostCenterCount: 1,
    allocatedLineCount: 0,
    totalIncome: 0,
    totalExpenses: 0,
    netIncome: 0,
  },
};

let requested: string[];
let container: HTMLDivElement;
let root: Root;
let client: QueryClient;

beforeAll(async () => {
  await loadLocale("en");
  await loadLocale("ar");
});

beforeEach(() => {
  companyNow = null;
  requested = [];
  vi.stubGlobal("fetch", async (input: string) => {
    requested.push(String(input));
    const path = String(input).split("?")[0];
    if (path.endsWith("/profitability")) return json(emptyReport);
    if (path.endsWith(REGISTER)) {
      return json([{ id: "cc1", companyId: "c1", code: "CC-1", name: "Sales", isActive: true }]);
    }
    throw new Error(`unexpected request ${input}`);
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  client?.clear();
  container.remove();
  vi.unstubAllGlobals();
  useI18n.getState().setLocale("en");
});

async function render() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client }, createElement(CostCenters)));
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  openProfitability();
}

// The P&L section lives on the Profitability tab; Radix unmounts inactive tabs.
function openProfitability() {
  act(() => {
    container
      .querySelector<HTMLElement>('[data-testid="tab-cost-centers-profitability"]')
      ?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
  });
}

const heading = () => container.querySelector("#cc-pl-title")?.textContent ?? "";

describe("cost center P&L period", () => {
  const fy = fiscalYearToDate(undefined, uaeTodayAsLocalDate());

  it("requests the financial year to date and shows it in the English heading", async () => {
    await render();
    const url = requested.find((u) => u.includes("/profitability"));
    expect(url).toContain(`startDate=${fy.startDate}&endDate=${fy.endDate}`);
    expect(heading()).toContain(t.en["pageLabels.costCenterPAndL"]);
    expect(heading()).toContain(fy.startDate);
    expect(heading()).toContain(fy.endDate);
    expect(container.querySelector('[data-testid="cost-center-pl-period"]')).toBeTruthy();
    expect(
      client.getQueryCache().find({
        queryKey: [`${REGISTER}/profitability?startDate=${fy.startDate}&endDate=${fy.endDate}`],
      })
    ).toBeTruthy();
  });

  it("shows the period in the Arabic heading with the Arabic range wording", async () => {
    act(() => useI18n.getState().setLocale("ar"));
    await render();
    expect(heading()).toContain(t.ar["pageLabels.costCenterPAndL"]);
    expect(heading()).toContain(fy.startDate);
    expect(heading()).toContain(t.ar["costCenters.ccPeriodRange"].split("{start}")[0].trim());
  });

  it("keys the report by period, so a new period is a new query", async () => {
    await render();
    const keys = client
      .getQueryCache()
      .getAll()
      .map((q) => String(q.queryKey[0]))
      .filter((k) => k.includes("/profitability"));
    expect(keys).toHaveLength(1);
    // A different period is a different cache entry, never the all-time one.
    expect(keys[0]).toMatch(/\?startDate=\d{4}-\d{2}-\d{2}&endDate=\d{4}-\d{2}-\d{2}$/);
    expect(keys[0]).not.toBe(`${REGISTER}/profitability`);
  });

  it("follows the company fiscal year when the company loads after the first render", async () => {
    await render();
    companyNow = { fiscalYearStartMonth: 4 };
    requested = [];
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client }, createElement(CostCenters)));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const april = fiscalYearToDate(4, uaeTodayAsLocalDate());
    expect(april.startDate.slice(5)).toBe("04-01");
    expect(requested.find((u) => u.includes("/profitability"))).toContain(
      `startDate=${april.startDate}&endDate=${april.endDate}`
    );
    expect(heading()).toContain(april.startDate);
  });

  it("puts the period in the Excel export as the first row", () => {
    const sheet = prepareCostCenterProfitabilityForExport(emptyReport, {
      startDate: "2026-01-01",
      endDate: "2026-06-30",
    });
    expect(sheet.rows[0].costCenter).toBe("Period: 2026-01-01 to 2026-06-30");
    expect(sheet.rows.at(-1)?.costCenter).toBe("TOTAL");
  });
});
