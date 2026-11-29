/**
 * A2: credential rotation for provider callbacks.
 *
 * Rotating a secret never drops events in flight: the retired value stays valid until an explicit
 * instant, then is refused. Both the per-company webhook token (inside the sealed credential
 * bundle) and a pinned provider signature key (ACUBE_SIGNATURE_PUBLIC_KEY, previous value in
 * ACUBE_SIGNATURE_PUBLIC_KEY_PREVIOUS until ACUBE_SIGNATURE_PUBLIC_KEY_PREVIOUS_UNTIL) support it.
 * A key fetched from the provider is already re-fetched once on a bad signature.
 */
import crypto, { type KeyObject } from "node:crypto";
import { publicKeyFrom } from "../acube-signature";

function sameSecret(given: string | undefined, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export type TokenVerdict = "current" | "previous" | "refused";

export function webhookTokenVerdict(
  given: string | undefined,
  current: string,
  previous: { token: string; until: Date } | null | undefined,
  now: Date = new Date()
): TokenVerdict {
  if (sameSecret(given, current)) return "current";
  if (previous && now.getTime() < previous.until.getTime() && sameSecret(given, previous.token)) {
    return "previous";
  }
  return "refused";
}

/** The retired pinned signature key, only while its grace window is open. */
export function previousPinnedSignatureKeys(
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date()
): KeyObject[] {
  const material = env.ACUBE_SIGNATURE_PUBLIC_KEY_PREVIOUS;
  const until = Date.parse(env.ACUBE_SIGNATURE_PUBLIC_KEY_PREVIOUS_UNTIL ?? "");
  if (!material || !Number.isFinite(until) || now.getTime() >= until) return [];
  try {
    return [publicKeyFrom(material)];
  } catch {
    return [];
  }
}
