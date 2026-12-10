/**
 * T-1099: one Idempotency-Key per form attempt. The key is made when the form first saves and kept
 * (same key on every retry, also after the content was edited) until a save is confirmed or the
 * form is discarded (closed, left). The server posts once per key and refuses a different request
 * under it, so a retry after a lost answer cannot post twice. The T-1098 notice and tick box still
 * show after a lost answer; this key is the second line behind them.
 */
import { apiRequest, ApiError } from "./queryClient";

export const REQUEST_KEY_HEADER = "Idempotency-Key";

const keys = new Map<string, string>();

function makeKey(): string {
  const id =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random()
          .toString(36)
          .slice(2)}`;
  return `req-${id}`;
}

/** Headers carrying this form's key, made on first use and kept until released. */
export function requestKeyHeaders(scope: string): Record<string, string> {
  let key = keys.get(scope);
  if (!key) {
    key = makeKey();
    keys.set(scope, key);
  }
  return { [REQUEST_KEY_HEADER]: key };
}

/** A confirmed save or a discarded form: the next save starts a new key. */
export function releaseRequestKey(scope: string): void {
  keys.delete(scope);
}

const replayed = new Set<string>();

/** POST/PATCH with this form's key; notes whether the server answered with an earlier save. */
export function keyedRequest(method: string, url: string, data: unknown, scope: string) {
  return apiRequest(method, url, data, requestKeyHeaders(scope), {
    onResponseHeaders: (headers) => {
      if (headers.get("Idempotent-Replayed") === "true") replayed.add(scope);
      else replayed.delete(scope);
    },
  });
}

/** True once when the last keyed answer for this form was an earlier save, never a new one. */
export function takeReplayed(scope: string): boolean {
  return replayed.delete(scope);
}

/** The server refused the key: an earlier save from this form went through (or was voided/deleted). */
export function isRequestKeyRefusal(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.status !== 409) return false;
  const code = error.body?.code;
  return code === "REQUEST_KEY_REUSED" || code === "REQUEST_RESULT_GONE";
}
