// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({ companyId: "c1", company: { id: "c1", name: "Co" } }),
}));

let container: HTMLDivElement;
let root: Root;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

beforeAll(async () => {
  const { loadLocale } = await import("../../client/src/lib/i18n");
  await loadLocale("en");
  await import("../../client/src/pages/reports/panels/ReportsHeader");
}, 120_000);

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : String(input);
      if (url.includes("/api/csrf-token")) return json({ csrfToken: "x" });
      if (url.includes("/api/integrations/status")) return json({});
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
  useI18n.getState().setLocale("en");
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
  hasFocusedReportSelection: boolean;
}) {
  const [{ queryClient }, { ReportsPageContext }, { default: ReportsHeader }] = await Promise.all([
    import("../../client/src/lib/queryClient"),
    import("../../client/src/pages/reports/context"),
    import("../../client/src/pages/reports/panels/ReportsHeader"),
  ]);
  const i18n = await import("../../client/src/lib/i18n");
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
      backToReportsHref: "/reports",
      dateRange: {},
      handleExportExcel: () => {},
      handleExportGoogleSheets: () => {},
      hasFocusedReportSelection: options.hasFocusedReportSelection,
      hasReportWorkflowContextFilters: false,
      isExporting: false,
      reportViewerGroups: [],
      selectedCompanyId: "c1",
      setDateRange: () => {},
      setReportWorkspaceTab: () => {},
      t: i18n.t.en,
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

describe("ReportsHeader Export visibility", () => {
  it("hides Export on the report catalogue when no report is open", async () => {
    await renderReportsHeader({
      activeReportWorkspaceTab: "reports",
      hasFocusedReportSelection: false,
    });

    expect(container.querySelector('[data-testid="button-export"]')).toBeNull();
  });

  it("shows Export when a report is open", async () => {
    await renderReportsHeader({
      activeReportWorkspaceTab: "reports",
      hasFocusedReportSelection: true,
    });

    expect(container.querySelector('[data-testid="button-export"]')).not.toBeNull();
  });

  it.each(["comparisons", "home"])(
    "hides Export on non-report workspaces even with a report focused (%s)",
    async (tab) => {
      await renderReportsHeader({
        activeReportWorkspaceTab: tab,
        hasFocusedReportSelection: true,
      });

      expect(container.querySelector('[data-testid="button-export"]')).toBeNull();
    }
  );
});
