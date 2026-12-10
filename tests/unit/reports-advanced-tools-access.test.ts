// T-847: Reports advanced tools are for accountant and firm roles only.
import { roleHasPermission } from "../../shared/permissions";
import { describe, expect, it } from "vitest";
import { reportWorkspaceTabFromLocation } from "../../client/src/pages/reports/model/reportWorkspace";
import {
  ADVANCED_WORKSPACE_TABS,
  canOpenReportDelivery,
  reportsRedirectHref,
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
    for (const tab of ["home", "suites", "comparisons", "automation", "setup"] as const) {
      expect(ADVANCED_WORKSPACE_TABS).toContain(tab);
      expect(resolveReportWorkspaceTab(tab, denied)).toEqual({ tab: "reports", redirect: true });
    }
  });
  it("does not gate delivery (the server allows it for settings.company)", () => {
    expect(resolveReportWorkspaceTab("delivery", denied)).toEqual({
      tab: "delivery",
      redirect: false,
    });
  });
  it("keeps ?tab= and ?report= when redirecting, and drops only workspace", () => {
    const params = new URLSearchParams("workspace=setup&tab=balance-sheet&report=trial-balance");
    params.delete("workspace");
    expect(reportsRedirectHref(params.toString())).toBe(
      "/reports?tab=balance-sheet&report=trial-balance"
    );
    expect(reportsRedirectHref("")).toBe("/reports");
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

describe("Scheduled delivery shortcut", () => {
  it("is offered to settings.company holders and hidden for viewer and bookkeeper", async () => {
    for (const role of ["owner", "admin"] as const) {
      expect(roleHasPermission(role, "settings.company")).toBe(true);
      expect(canOpenReportDelivery({ canManageCompany: true, advancedAllowed: false })).toBe(true);
    }
    for (const role of ["viewer", "bookkeeper"] as const) {
      expect(roleHasPermission(role, "settings.company")).toBe(false);
      expect(canOpenReportDelivery({ canManageCompany: false, advancedAllowed: false })).toBe(
        false
      );
    }
    expect(canOpenReportDelivery({ canManageCompany: false, advancedAllowed: true })).toBe(true);

    const { createElement } = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { Router } = await import("wouter");
    const { loadLocale } = await import("../../client/src/lib/i18n");
    const { StatementsQuickPanel } = await import("../../client/src/pages/reports/StatementParts");
    await loadLocale("en");
    const render = (props: object) =>
      renderToStaticMarkup(
        createElement(
          Router,
          { hook: (() => ["/reports", () => {}]) as any },
          createElement(StatementsQuickPanel, { companyId: "c1", ...props } as any)
        )
      );
    expect(render({})).not.toContain("button-reports-scheduled-delivery");
    const shown = render({ onShowDelivery: () => {} });
    expect(shown).toContain("button-reports-scheduled-delivery");
    expect(shown).toContain("Scheduled delivery");

    expect(render({})).not.toContain("button-reports-export-pack");
    const withPack = render({ onExportPack: () => {} });
    expect(withPack).toContain("button-reports-export-pack");
    expect(withPack).not.toContain("button-reports-scheduled-delivery");
  }, 120_000);
});

// T-854: the automation workspace was removed; old links fall back to the default view.
describe("removed automation workspace", () => {
  it("sends ?workspace=automation and the old automation anchors to the default reports view", () => {
    expect(reportWorkspaceTabFromLocation("?workspace=automation", "")).toBe("reports");
    for (const anchor of [
      "#report-automation-operations",
      "#automation-rule-x",
      "#report-trigger-rule-x",
      "#trigger-rules-title",
      "#decision-shortcuts-title",
      "#automation-starters-title",
      "#report-workflow-readiness-title",
    ]) {
      expect(reportWorkspaceTabFromLocation("", anchor)).toBe("reports");
    }
  });
});
