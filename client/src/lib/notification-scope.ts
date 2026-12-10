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
