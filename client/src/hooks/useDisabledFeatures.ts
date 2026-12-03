import { useCurrentUser } from "@/hooks/useCurrentUser";
import { disabledIdForRoute } from "@shared/pilot-exclusions";
import { featureForRoute } from "@/lib/plan-routes";

const NONE: readonly string[] = [];

/**
 * T-320: the features this deployment keeps out of reach (server env DISABLED_FEATURES), carried
 * on the user object /api/auth/me already returns (no extra request). Empty on every normal deploy.
 */
export function useDisabledFeatures(): readonly string[] {
  const { data } = useCurrentUser();
  const list = data?.disabledFeatures;
  return Array.isArray(list) ? (list as string[]) : NONE;
}

/** True when a client route belongs to a disabled feature (the nav hides it, the route 404s). */
export function routeIsDisabled(path: string, disabled: readonly string[]): boolean {
  return disabledIdForRoute(path, disabled, featureForRoute) !== null;
}

export function useRouteDisabled(path: string): boolean {
  return routeIsDisabled(path, useDisabledFeatures());
}
