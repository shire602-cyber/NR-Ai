// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { reportWorkspaceTabFromLocation } from "../../client/src/pages/reports/model/reportWorkspace";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({ companyId: "c1", company: { id: "c1", name: "Co" } }),
}));

vi.mock("../../client/src/pages/reports/insights/InsightsPanel", () => ({
  default: () => null,
}));

let container: HTMLDivElement;
let root: Root;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

beforeAll(async () => {
  const { loadLocale } = await import("../../client/src/lib/i18n");
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
  await Promise.all([
    import("../../client/src/pages/reports/panels/ReportsHeader"),
    import("../../client/src/pages/Reports"),
    import("../../client/src/pages/reports/PartyStatements"),
  ]);
}, 120_000);

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : String(input);
      if (url.includes("/api/csrf-token")) return json({ csrfToken: "x" });
      if (url.includes("/customer-contacts") || url.includes("/vendors")) return json([]);
      return json({});
    })
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  const { useI18n } = await import("../../client/src/lib/i18n");
  act(() => {
    useI18n.getState().setLocale("en");
  });
});

async function flush() {
  for (let i = 0; i < 10; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function renderReportsHeader(options: {
  activeReportWorkspaceTab: string;
  advancedAccess: { known: boolean; allowed: boolean };
  locale?: "en" | "ar";
  setReportWorkspaceTab?: (tab: string) => void;
}) {
  const locale = options.locale ?? "en";
  const [{ queryClient }, { ReportsPageContext }, { default: ReportsHeader }, i18n] =
    await Promise.all([
      import("../../client/src/lib/queryClient"),
      import("../../client/src/pages/reports/context"),
      import("../../client/src/pages/reports/panels/ReportsHeader"),
      import("../../client/src/lib/i18n"),
    ]);
  await act(async () => {
    i18n.useI18n.getState().setLocale(locale);
  });
  queryClient.clear();
  const [{ companyAccessQueryKey }, { permissionsForRole }] = await Promise.all([
    import("../../client/src/lib/auth"),
    import("../../shared/permissions"),
  ]);
  queryClient.setQueryData(companyAccessQueryKey("c1"), {
    role: "owner",
    permissions: permissionsForRole("owner"),
    grantableRoles: [],
    viaFirmAccess: false,
  });
  const ctx = new Proxy(
    {
      activeReportWorkspaceTab: options.activeReportWorkspaceTab,
      advancedAccess: options.advancedAccess,
      backToReportsHref: "/reports",
      dateRange: {},
      handleExportExcel: () => {},
      handleExportGoogleSheets: () => {},
      hasFocusedReportSelection: false,
      hasReportWorkflowContextFilters: false,
      isExporting: false,
      reportViewerGroups: [],
      selectedCompanyId: "c1",
      setDateRange: () => {},
      setReportWorkspaceTab: options.setReportWorkspaceTab ?? (() => {}),
      t: i18n.t[locale],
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
  await flush();
}

async function renderPartyStatements(locale: "en" | "ar" = "en") {
  const [{ queryClient }, { default: PartyStatements }, i18n] = await Promise.all([
    import("../../client/src/lib/queryClient"),
    import("../../client/src/pages/reports/PartyStatements"),
    import("../../client/src/lib/i18n"),
  ]);
  await act(async () => {
    i18n.useI18n.getState().setLocale(locale);
  });
  queryClient.clear();
  await act(async () => {
    root.render(
      createElement(QueryClientProvider, { client: queryClient }, createElement(PartyStatements))
    );
  });
  await flush();
}

async function renderInsightsPage(locale: "en" | "ar" = "en") {
  const [{ queryClient }, { default: Reports }, i18n] = await Promise.all([
    import("../../client/src/lib/queryClient"),
    import("../../client/src/pages/Reports"),
    import("../../client/src/lib/i18n"),
  ]);
  await act(async () => {
    i18n.useI18n.getState().setLocale(locale);
  });
  queryClient.clear();
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          Router,
          {
            hook: (() => ["/reports", () => {}]) as never,
            searchHook: () => "workspace=insights",
          },
          createElement(Reports)
        )
      )
    );
  });
  await flush();
}

describe("ReportsHeader delivery workspace back link (T-2028)", () => {
  it("renders a Back to reports link instead of the tab bar when delivery is opened without advanced access", async () => {
    await renderReportsHeader({
      activeReportWorkspaceTab: "delivery",
      advancedAccess: { known: true, allowed: false },
    });

    const backLink = container.querySelector('[data-testid="button-delivery-back-to-reports"]');
    expect(backLink).not.toBeNull();
    expect(backLink?.getAttribute("href")).toBe("/reports");
    expect(backLink?.textContent?.trim()).toBe("Back to reports");
    expect(container.querySelectorAll('[data-testid^="reports-workspace-tab-"]')).toHaveLength(0);
  });

  it("keeps the workspace tab bar and renders no delivery back link while advanced access is unknown", async () => {
    await renderReportsHeader({
      activeReportWorkspaceTab: "delivery",
      advancedAccess: { known: false, allowed: false },
    });

    expect(container.querySelector('[data-testid="button-delivery-back-to-reports"]')).toBeNull();
    expect(
      container.querySelectorAll('[data-testid^="reports-workspace-tab-"]').length
    ).toBeGreaterThan(0);
  });

  it("keeps the workspace tab bar and renders no delivery back link for users with advanced access", async () => {
    await renderReportsHeader({
      activeReportWorkspaceTab: "delivery",
      advancedAccess: { known: true, allowed: true },
    });

    expect(container.querySelector('[data-testid="button-delivery-back-to-reports"]')).toBeNull();
    expect(
      container.querySelectorAll('[data-testid^="reports-workspace-tab-"]').length
    ).toBeGreaterThan(0);
  });

  it("calls setReportWorkspaceTab with reports when clicking the delivery back link", async () => {
    const setReportWorkspaceTab = vi.fn();
    await renderReportsHeader({
      activeReportWorkspaceTab: "delivery",
      advancedAccess: { known: true, allowed: false },
      setReportWorkspaceTab,
    });

    const backLink = container.querySelector<HTMLAnchorElement>(
      '[data-testid="button-delivery-back-to-reports"]'
    );
    expect(backLink).not.toBeNull();
    expect(backLink?.getAttribute("href")).toBe("/reports");

    await act(async () => {
      backLink?.click();
    });

    expect(setReportWorkspaceTab).toHaveBeenCalledTimes(1);
    expect(setReportWorkspaceTab).toHaveBeenCalledWith("reports");
  });

  it("resolves delivery from hash-only or query locations and reports from bare /reports", () => {
    expect(reportWorkspaceTabFromLocation("", "#report-delivery-subscriptions-title")).toBe(
      "delivery"
    );
    expect(reportWorkspaceTabFromLocation("?workspace=delivery", "")).toBe("delivery");

    const backLinkTarget = new URL("/reports", "http://localhost");
    expect(reportWorkspaceTabFromLocation(backLinkTarget.search, backLinkTarget.hash)).toBe(
      "reports"
    );
  });
});

describe("Reports and PartyStatements eyebrows and back link (T-2029)", () => {
  it("renders the Arabic Insights eyebrow on ReportsHeader with no English literal", async () => {
    await renderReportsHeader({
      activeReportWorkspaceTab: "reports",
      advancedAccess: { known: true, allowed: false },
      locale: "ar",
    });

    const eyebrow = container.querySelector("header .eyebrow");
    expect(eyebrow?.textContent?.trim()).toBe("التحليلات");
    expect(eyebrow?.textContent).not.toContain("Insights");
  });

  it("renders the Arabic Insights eyebrow on InsightsPage with no English literal", async () => {
    await renderInsightsPage("ar");

    const eyebrow = container.querySelector("header .eyebrow");
    expect(eyebrow?.textContent?.trim()).toBe("التحليلات");
    expect(eyebrow?.textContent).not.toContain("Insights");
  });

  it("renders the Arabic Reports eyebrow on PartyStatements with no English literal", async () => {
    await renderPartyStatements("ar");

    const eyebrow = container.querySelector("header .eyebrow");
    expect(eyebrow?.textContent?.trim()).toBe("التقارير");
    expect(eyebrow?.textContent).not.toContain("Reports");
  });

  it("renders PartyStatements back link with 'Back to reports' label and /reports href", async () => {
    await renderPartyStatements("en");

    const backLink = container.querySelector('header a[href="/reports"]');
    expect(backLink).not.toBeNull();
    expect(backLink?.getAttribute("href")).toBe("/reports");
    expect(backLink?.textContent?.trim()).toBe("Back to reports");
  });
});
