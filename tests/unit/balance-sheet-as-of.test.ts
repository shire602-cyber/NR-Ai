// @vitest-environment jsdom
/**
 * Reports > Balance sheet is a point-in-time snapshot: the header filter offers as-of presets
 * (Today, End of last month/quarter/year + a date), the query carries `?asOf=`, and "today" is the
 * UAE business day. Other reports keep their period presets.
 */
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  balanceSheetAsOfForPreset,
  balanceSheetAsOfParams,
  effectiveBalanceSheetAsOf,
  matchBalanceSheetAsOfPreset,
  parseAsOfDate,
} from "../../client/src/pages/reports/model/balanceSheetAsOf";
import { uaeToday } from "../../shared/uae-date";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({ companyId: "c1", company: { id: "c1", name: "Co" } }),
}));

describe("balance sheet as-of presets (pure)", () => {
  const today = "2026-11-30";
  it("computes the presets from the UAE day", () => {
    expect(balanceSheetAsOfForPreset("today", today)).toBe("2026-11-30");
    expect(balanceSheetAsOfForPreset("end-of-last-month", today)).toBe("2026-10-31");
    expect(balanceSheetAsOfForPreset("end-of-last-quarter", today)).toBe("2026-09-30");
    expect(balanceSheetAsOfForPreset("end-of-last-year", today)).toBe("2025-12-31");
  });
  it("handles January and a quarter's first day", () => {
    expect(balanceSheetAsOfForPreset("end-of-last-month", "2027-01-15")).toBe("2026-12-31");
    expect(balanceSheetAsOfForPreset("end-of-last-quarter", "2027-01-15")).toBe("2026-12-31");
    expect(balanceSheetAsOfForPreset("end-of-last-quarter", "2026-07-01")).toBe("2026-06-30");
    expect(balanceSheetAsOfForPreset("end-of-last-month", "2026-03-10")).toBe("2026-02-28");
  });
  it("End of last month and Today produce different asOf query params", () => {
    const a = balanceSheetAsOfParams(balanceSheetAsOfForPreset("today", today));
    const b = balanceSheetAsOfParams(balanceSheetAsOfForPreset("end-of-last-month", today));
    expect(a).not.toBe(b);
    expect(a).toContain("asOf=2026-11-30");
    expect(b).toContain("asOf=2026-10-31");
    expect(a).not.toContain("startDate");
  });
  it("never exceeds the UAE day, even when the UTC date is still yesterday", () => {
    // 21:00 UTC on 30 Nov is already 1 Dec in the UAE (UTC+4).
    const now = new Date("2026-11-30T21:00:00Z");
    const uae = uaeToday(now);
    expect(uae).toBe("2026-12-01");
    expect(balanceSheetAsOfForPreset("today", uae)).toBe("2026-12-01");
    expect(effectiveBalanceSheetAsOf(null, uae)).toBe("2026-12-01");
    expect(effectiveBalanceSheetAsOf("2027-03-31", uae)).toBe(uae);
    expect(effectiveBalanceSheetAsOf("garbage", uae)).toBe(uae);
    expect(effectiveBalanceSheetAsOf("2026-10-31", uae)).toBe("2026-10-31");
  });
  it("validates dates and matches presets", () => {
    expect(parseAsOfDate("2026-02-30")).toBeNull();
    expect(parseAsOfDate("2026-02-28")).toBe("2026-02-28");
    expect(matchBalanceSheetAsOfPreset("2026-10-31", today)).toBe("end-of-last-month");
    expect(matchBalanceSheetAsOfPreset("2026-10-30", today)).toBeNull();
  });
});

let container: HTMLDivElement;
let root: Root;

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

beforeAll(async () => {
  const { loadLocale } = await import("../../client/src/lib/i18n");
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});
beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes("/api/csrf-token") ? json({ csrfToken: "x" }) : json({})
    )
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

async function renderHeader(overrides: Record<string, unknown>) {
  const [{ queryClient }, { ReportsPageContext }, { default: ReportsHeader }] = await Promise.all([
    import("../../client/src/lib/queryClient"),
    import("../../client/src/pages/reports/context"),
    import("../../client/src/pages/reports/panels/ReportsHeader"),
  ]);
  const i18n = await import("../../client/src/lib/i18n");
  queryClient.clear();
  const ctx = new Proxy(
    {
      activeReportWorkspaceTab: "reports",
      backToReportsHref: "/reports",
      dateRange: {},
      handleExportExcel: () => {},
      handleExportGoogleSheets: () => {},
      hasFocusedReportSelection: true,
      hasReportWorkflowContextFilters: false,
      isExporting: false,
      reportViewerGroups: [],
      selectedCompanyId: "c1",
      setDateRange: () => {},
      setBalanceSheetAsOf: () => {},
      t: i18n.t.en,
      ...overrides,
    } as Record<string, unknown>,
    { get: (target, key) => (key in target ? target[key as string] : undefined) }
  );
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          ReportsPageContext.Provider,
          { value: ctx as never },
          createElement(ReportsHeader)
        )
      )
    );
  });
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

describe("Reports header filter", () => {
  it("balance sheet: shows as-of presets and a date, not the period presets", async () => {
    const calls: string[] = [];
    await renderHeader({
      balanceSheetAsOf: "2026-11-30",
      setBalanceSheetAsOf: (v: string) => calls.push(v),
    });
    const filter = container.querySelector('[data-testid="balance-sheet-as-of-filter"]');
    expect(filter).not.toBeNull();
    expect(filter?.textContent).toContain("Today");
    expect(filter?.textContent).toContain("End of last month");
    expect(filter?.textContent).toContain("End of last quarter");
    expect(filter?.textContent).toContain("End of last year");
    expect(container.querySelector('[data-testid="input-bs-as-of-date"]')).not.toBeNull();
    expect(container.textContent).not.toContain("This Month");

    const click = async (id: string) =>
      act(async () => {
        (container.querySelector(`[data-testid="${id}"]`) as HTMLElement).click();
      });
    await click("button-bs-as-of-today");
    await click("button-bs-as-of-end-of-last-month");
    expect(calls).toHaveLength(2);
    expect(calls[0]).toBe(uaeToday());
    expect(calls[1]).not.toBe(calls[0]);
    expect(calls[1] < calls[0]).toBe(true);
  }, 30_000);

  it("other reports (balanceSheetAsOf null) keep the period presets", async () => {
    await renderHeader({ balanceSheetAsOf: null });
    expect(container.querySelector('[data-testid="balance-sheet-as-of-filter"]')).toBeNull();
    expect(container.textContent).toMatch(/Period/);
  });
});

describe("Balance sheet tab", () => {
  it("shows the as-of date as the heading and a prior-year-end column", async () => {
    const [{ queryClient }, { ReportsPageContext }, { default: BalanceSheetTab }] =
      await Promise.all([
        import("../../client/src/lib/queryClient"),
        import("../../client/src/pages/reports/context"),
        import("../../client/src/pages/reports/tabs/BalanceSheetTab"),
      ]);
    const i18n = await import("../../client/src/lib/i18n");
    const line = (accountCode: string, amount: number) => ({
      accountCode,
      accountName: `Acct ${accountCode}`,
      amount,
    });
    const section = (lines: ReturnType<typeof line>[]) => ({
      current: { lines },
      nonCurrent: { lines: [] },
      total: 0,
    });
    const ctx = {
      balanceSheet: {
        assets: [line("1000", 500)],
        liabilities: [line("2000", 100)],
        equity: [line("3000", 400)],
        totalAssets: 500,
        totalLiabilities: 100,
        totalEquity: 400,
        reportCurrency: "AED",
        statement: {
          comparison: {
            asOf: "2025-12-31",
            assets: section([line("1000", 300), line("1100", 50)]),
            liabilities: section([line("2000", 60)]),
            equity: { lines: [line("3000", 290)] },
            totalAssets: 350,
            totalLiabilities: 60,
            totalEquity: 290,
          },
        },
      },
      balanceSheetAsOf: "2026-11-30",
      bsFetchStatus: "idle",
      dateRange: {},
      reportLoadErrors: {},
      selectedCompanyId: "c1",
      t: i18n.t.en,
    };
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(
            ReportsPageContext.Provider,
            { value: ctx as never },
            createElement(BalanceSheetTab)
          )
        )
      );
    });
    expect(container.querySelector('[data-testid="balance-sheet-as-of"]')?.textContent).toContain(
      "30 Nov 2026"
    );
    expect(container.textContent).toContain("Prior year end (31 Dec 2025)");
    expect(container.textContent).toContain("Acct 1100"); // prior-only account still listed
    expect(container.querySelector('[data-testid="balance-sheet-equity-note"]')).not.toBeNull();
  }, 30_000);
});
