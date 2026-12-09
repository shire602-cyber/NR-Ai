// Who may open the Reports advanced workspaces (home, suites, comparisons, automation, setup): accountants and firm users. Everyone else gets the default reports view.
import type { ReportWorkspaceTab } from "./reportWorkspace";

/**
 * Workspaces that are not the report catalogue. `delivery` is deliberately absent: the server
 * allows delivery settings for settings.company (owner, admin), so it is not accountant-only.
 * `insights` is a separate mode, not listed here. */
export const ADVANCED_WORKSPACE_TABS: readonly ReportWorkspaceTab[] = [
  "home",
  "suites",
  "comparisons",
  "automation",
  "setup",
];

export function canUseAdvancedReportTools(input: {
  companyRole?: string | null;
  viaFirmAccess?: boolean;
  isFirmUser?: boolean;
}): boolean {
  if (input.viaFirmAccess || input.isFirmUser) return true;
  return (input.companyRole ?? "").trim().toLowerCase() === "accountant";
}

/**
 * The workspace to render. While access is unknown (`known` false) an advanced workspace is not
 * shown, so it never flashes for a role that will be refused; `redirect` is true only once the
 * role is known and not allowed.
 */
export function resolveReportWorkspaceTab(
  requested: ReportWorkspaceTab,
  access: { known: boolean; allowed: boolean }
): { tab: ReportWorkspaceTab; redirect: boolean } {
  if (!ADVANCED_WORKSPACE_TABS.includes(requested) || access.allowed) {
    return { tab: requested, redirect: false };
  }
  return { tab: "reports", redirect: access.known };
}

/** Redirect target for a refused advanced workspace: the query string without `workspace`. */
export function reportsRedirectHref(queryWithoutWorkspace: string): string {
  return queryWithoutWorkspace ? `/reports?${queryWithoutWorkspace}` : "/reports";
}

/** The Scheduled delivery shortcut: settings.company (owner, admin) or the advanced tools. */
export function canOpenReportDelivery(input: {
  canManageCompany: boolean;
  advancedAllowed: boolean;
}): boolean {
  return input.canManageCompany || input.advancedAllowed;
}
