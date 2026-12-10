import { useEffect } from "react";
import { releaseRequestKey } from "@/lib/request-key";

/**
 * A form's request key lives while its scope is active ("" = no form open). A new scope, a closed
 * form or an unmount discards the key, so reopening a form starts a fresh attempt.
 */
export function useRequestKeyScope(scope: string): void {
  useEffect(() => {
    if (!scope) return;
    releaseRequestKey(scope);
    return () => releaseRequestKey(scope);
  }, [scope]);
}
