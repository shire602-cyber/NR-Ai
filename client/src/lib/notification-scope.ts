export function isFirmNotificationRoute(pathname: string): boolean {
  const path = pathname.split(/[?#]/)[0] || "/";
  return path === "/firm" || path.startsWith("/firm/");
}

export function notificationScopeCompanyId(
  pathname: string,
  activeCompanyId: string | undefined
): string | undefined {
  if (isFirmNotificationRoute(pathname)) return undefined;
  return activeCompanyId;
}

export function notificationsPath(scopeCompanyId?: string): string {
  return scopeCompanyId
    ? `/api/notifications?companyId=${encodeURIComponent(scopeCompanyId)}`
    : "/api/notifications";
}

export function notificationsReadAllPath(scopeCompanyId?: string): string {
  return scopeCompanyId
    ? `/api/notifications/read-all?companyId=${encodeURIComponent(scopeCompanyId)}`
    : "/api/notifications/read-all";
}

export function isNotificationsQueryKey(queryKey: readonly unknown[]): boolean {
  return typeof queryKey[0] === "string" && queryKey[0].startsWith("/api/notifications");
}

export function isNotificationInScope(
  n: { companyId?: string | null },
  scopeCompanyId?: string
): boolean {
  if (!scopeCompanyId) return true;
  return n.companyId == null || n.companyId === scopeCompanyId;
}

/**
 * Decides what the bell and page may request. Firm routes use all clients. A company route waits
 * until the company list has resolved (no request, so no other company's rows flash), then scopes
 * to the active company. A person with no company at all gets account-level notices only.
 */
export function resolveNotificationScope(
  pathname: string,
  activeCompanyId: string | undefined,
  companyListState: string
): { ready: boolean; scopeCompanyId: string | undefined } {
  if (isFirmNotificationRoute(pathname)) return { ready: true, scopeCompanyId: undefined };
  if (activeCompanyId) return { ready: true, scopeCompanyId: activeCompanyId };
  if (companyListState === "empty") return { ready: true, scopeCompanyId: undefined };
  return { ready: false, scopeCompanyId: undefined };
}

export type NotificationPageScope = "company" | "all";

export function parseNotificationScope(search: string): NotificationPageScope {
  return new URLSearchParams(search).get("scope") === "all" ? "all" : "company";
}

/**
 * Decides what the Notifications page requests. `?scope=all` loads every visible notice and never
 * waits on the company list. Otherwise the page stays in company mode and waits for the company
 * list to resolve before requesting.
 */
export function resolvePageNotificationScope(
  search: string,
  activeCompanyId: string | undefined,
  companyListState: string
): { ready: boolean; scopeCompanyId: string | undefined; mode: NotificationPageScope } {
  const mode = parseNotificationScope(search);
  if (mode === "all") return { ready: true, scopeCompanyId: undefined, mode };
  if (activeCompanyId) return { ready: true, scopeCompanyId: activeCompanyId, mode };
  if (companyListState === "empty") return { ready: true, scopeCompanyId: undefined, mode };
  return { ready: false, scopeCompanyId: undefined, mode };
}
