/**
 * T-1099: one Idempotency-Key per form attempt. The key is made when the form first saves and kept
 * (same key on every retry, also after the content was edited) until a save is confirmed or the
 * form is discarded (closed, left). The server posts once per key and refuses a different request
 * under it, so a retry after a lost answer cannot post twice. The T-1098 notice and tick box still
 * show after a lost answer; this key is the second line behind them.
 */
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
