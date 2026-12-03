import { lazy, Suspense, type ReactNode } from "react";
import { useLocation } from "wouter";
import { useRouteDisabled } from "@/hooks/useDisabledFeatures";

const NotFound = lazy(() => import("@/pages/not-found"));

/**
 * T-320: a route that belongs to a feature this deployment excludes (DISABLED_FEATURES) shows the
 * app's own not-found view, the same answer the API gives (404 FEATURE_DISABLED).
 */
export function PilotRouteGate({ children }: { children: ReactNode }) {
  const [location] = useLocation();
  const disabled = useRouteDisabled(location);
  if (!disabled) return <>{children}</>;
  return (
    <Suspense fallback={null}>
      <NotFound />
    </Suspense>
  );
}
