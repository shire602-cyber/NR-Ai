// T-847: Reports advanced tools are for accountant and firm roles only.
import { describe, expect, it } from "vitest";
import {
  ADVANCED_WORKSPACE_TABS,
  canUseAdvancedReportTools,
  resolveReportWorkspaceTab,
} from "../../client/src/pages/reports/model/advancedAccess";

describe("canUseAdvancedReportTools", () => {
  it("allows accountants and firm users only", () => {
    expect(canUseAdvancedReportTools({ companyRole: "accountant" })).toBe(true);
    expect(canUseAdvancedReportTools({ companyRole: "viewer", viaFirmAccess: true })).toBe(true);
    expect(canUseAdvancedReportTools({ isFirmUser: true })).toBe(true);
    for (const role of ["owner", "admin", "bookkeeper", "approver", "employee", "viewer", null]) {
      expect(canUseAdvancedReportTools({ companyRole: role })).toBe(false);
    }
  });
});

describe("resolveReportWorkspaceTab", () => {
  const denied = { known: true, allowed: false };
  it("redirects every advanced workspace to the default view for other roles", () => {
    for (const tab of [
      "home",
      "suites",
      "comparisons",
      "automation",
      "setup",
      "delivery",
    ] as const) {
      expect(ADVANCED_WORKSPACE_TABS).toContain(tab);
      expect(resolveReportWorkspaceTab(tab, denied)).toEqual({ tab: "reports", redirect: true });
    }
  });
  it("keeps the default view and does not redirect it", () => {
    expect(resolveReportWorkspaceTab("reports", denied)).toEqual({
      tab: "reports",
      redirect: false,
    });
  });
  it("does not show an advanced workspace, or redirect, while access is unknown", () => {
    expect(resolveReportWorkspaceTab("suites", { known: false, allowed: false })).toEqual({
      tab: "reports",
      redirect: false,
    });
  });
  it("lets accountants open any workspace", () => {
    expect(resolveReportWorkspaceTab("setup", { known: true, allowed: true })).toEqual({
      tab: "setup",
      redirect: false,
    });
  });
});

describe("StatementsQuickPanel advanced tools entry", () => {
  it("renders the entry only when the caller may open the advanced tools", async () => {
    const { createElement } = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { Router } = await import("wouter");
    const { loadLocale } = await import("../../client/src/lib/i18n");
    const { StatementsQuickPanel } = await import("../../client/src/pages/reports/StatementParts");
    await loadLocale("en");
    const base = { companyId: "c1", baseCurrency: "AED" };
    const wrap = (props: object) =>
      createElement(
        Router,
        { hook: (() => ["/reports", () => {}]) as any },
        createElement(StatementsQuickPanel, props as any)
      );
    const hidden = renderToStaticMarkup(wrap(base));
    expect(hidden).not.toContain("button-reports-advanced-tools");
    const shown = renderToStaticMarkup(wrap({ ...base, onShowAdvanced: () => {} }));
    expect(shown).toContain("button-reports-advanced-tools");
  }, 120_000);
});
