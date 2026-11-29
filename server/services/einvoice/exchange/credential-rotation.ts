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
import { createLogger } from "../../../config/logger";

const log = createLogger("einvoice-rotation");

/** The longest a retired secret may stay valid. */
export const MAX_GRACE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

const STRICT_ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

/** First instant this process saw each (label, value) configuration, and what it already logged. */
const firstSeen = new Map<string, number>();
const logged = new Set<string>();

function logOnce(key: string, label: string, message: string): void {
  if (logged.has(key)) return;
  logged.add(key);
  log.error({ label }, message);
}

function strictInstant(raw: string | undefined | null): number {
  const text = raw?.trim() ?? "";
  return STRICT_ISO_WITH_ZONE.test(text) ? Date.parse(text) : Number.NaN;
}

/**
 * A grace-window end from configuration. Strict ISO 8601 with a zone. The window is capped at 30
 * days measured from the rotation start, not from "now" (which would let a window be re-armed on
 * every call). The start is the explicit `since` instant when configured; otherwise the first
 * time this process saw this exact value, so a window that is too long when first seen is
 * refused and stays refused. Anything invalid yields null (no previous secret) and is logged once
 * per configuration value, not on every webhook.
 */
export function parseGraceUntil(
  raw: string | undefined | null,
  label: string,
  now: Date = new Date(),
  since?: string | null
): Date | null {
  if (!raw) return null;
  const key = `${label}|${raw.trim()}|${since ?? ""}`;
  const ms = strictInstant(raw);
  if (!Number.isFinite(ms)) {
    logOnce(key, label, "Rotation grace window ignored: not ISO 8601 with a zone");
    return null;
  }
  let start: number;
  if (since) {
    start = strictInstant(since);
    if (!Number.isFinite(start)) {
      logOnce(key, label, "Rotation start ignored the window: not ISO 8601 with a zone");
      return null;
    }
  } else {
    if (!firstSeen.has(key)) firstSeen.set(key, now.getTime());
    start = firstSeen.get(key)!;
  }
  if (ms - start > MAX_GRACE_WINDOW_MS) {
    logOnce(key, label, "Rotation grace window ignored: longer than 30 days from rotation start");
    return null;
  }
  return new Date(ms);
}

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
  const until = material
    ? parseGraceUntil(
        env.ACUBE_SIGNATURE_PUBLIC_KEY_PREVIOUS_UNTIL,
        "ACUBE_SIGNATURE_PUBLIC_KEY_PREVIOUS_UNTIL",
        now,
        env.ACUBE_SIGNATURE_PUBLIC_KEY_PREVIOUS_SINCE
      )
    : null;
  if (!material || !until || now.getTime() >= until.getTime()) return [];
  try {
    return [publicKeyFrom(material)];
  } catch {
    return [];
  }
}
