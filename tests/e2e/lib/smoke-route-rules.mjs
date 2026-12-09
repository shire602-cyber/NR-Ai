/* Pure rules for tests/e2e/authenticated-smoke-crawl.mjs (kept apart so a unit test can load them). */

/** Routes that redirect on purpose: route -> final path prefixes that count as a pass. */
export const EXPECTED_REDIRECTS = {
  // client/src/App.tsx: /advanced-reports -> /analytics?view=reports, which lands on /reports.
  "/advanced-reports": ["/reports", "/analytics"],
};

/** True when `finalPath` is an acceptable landing for `route` (itself, or an expected redirect). */
export function isExpectedFinalPath(route, finalPath) {
  if (finalPath.startsWith(route)) return true;
  return (EXPECTED_REDIRECTS[route] ?? []).some((prefix) => finalPath.startsWith(prefix));
}

export const FIRM_ROUTE_PREFIX = "/firm/";

/**
 * Decide what to do with firm routes given the /api/firm/context status (403 = not firm staff).
 * Returns { routes, skipped, error }: `error` is set when firm routes were explicitly requested.
 */
export function planFirmRoutes({ routes, profile, firmContextStatus, customRoutes = false }) {
  const isFirm = (r) => r.startsWith(FIRM_ROUTE_PREFIX);
  if (firmContextStatus !== 403 || !routes.some(isFirm)) {
    return { routes, skipped: [], error: null };
  }
  const message = "SKIPPED: account is not firm staff (GET /api/firm/context -> 403)";
  if (profile === "firm" && !customRoutes) {
    return { routes, skipped: [], error: `AUTH_CRAWL_PROFILE=firm requested but ${message}` };
  }
  return { routes: routes.filter((r) => !isFirm(r)), skipped: routes.filter(isFirm), error: null };
}
