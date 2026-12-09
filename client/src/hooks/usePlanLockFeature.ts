import { useLocation } from "wouter";
import { PLAN_LOCK_ALWAYS_OPEN, featureForRoute } from "@/lib/plan-routes";
import { useSubscription } from "@/hooks/useSubscription";
import type { PlanFeature } from "@shared/plans";

/** Returns the gated plan feature for the current route when PlanLockBanner applies, else null. */
export function usePlanLockFeature(): PlanFeature | null {
  const [location] = useLocation();
  const { enforcement, planState, canWrite } = useSubscription();
  if (!enforcement || planState !== "active") return null;
  if (PLAN_LOCK_ALWAYS_OPEN.some((p) => location === p || location.startsWith(`${p}/`)))
    return null;

  const feature = featureForRoute(location);
  if (!feature || canWrite(feature)) return null;
  return feature;
}
