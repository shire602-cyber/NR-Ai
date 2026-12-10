// Single capture point for errors we want to be alertable in production.
//
// It logs a structured `captured` record via pino and, when OPS_ALERT_EMAIL is set, queues an
// alert email through the outbox (see ops-alerts.ts). No third-party processor: wire any future
// external tracker here, not at the dozens of call sites.

import { createLogger } from "../config/logger";
import {
  forwardOpsAlert,
  opsAlertPathActive,
  type OpsAlertOptions,
  type OpsAlertOutcome,
} from "./ops-alerts";

const log = createLogger("monitoring");

export interface CaptureContext {
  requestId?: string | null;
  method?: string;
  route?: string;
  code?: string;
  operational?: boolean;
  unhandled?: boolean;
  source?: "unhandledRejection" | "uncaughtException";
  fatal?: boolean;
  /** Registered background job name (T-232). */
  jobName?: string;
  /** Outbox message kind (email category), never an address or body (T-232). */
  messageKind?: string;
  /** Counts and ages only, shown in the alert email when plain text. */
  note?: string;
}

function errorType(error: unknown): string {
  for (const type of [TypeError, RangeError, ReferenceError, SyntaxError, URIError]) {
    if (error instanceof type) return type.name;
  }
  return error instanceof Error ? "Error" : typeof error;
}

/**
 * Record an error for alerting/diagnosis. Logs, then (when OPS_ALERT_EMAIL is set and a mail
 * provider exists) queues an alert email through the outbox. Fire-and-forget; never throws.
 */
export function captureException(error: unknown, context: CaptureContext = {}): void {
  captureExceptionAndAlert(error, context).catch(() => undefined);
}

/** Same as captureException but resolves with what the alert path did (the test-incident route). */
export async function captureExceptionAndAlert(
  error: unknown,
  context: CaptureContext = {},
  options: OpsAlertOptions = {}
): Promise<OpsAlertOutcome> {
  try {
    // Messages and stacks can embed SQL parameters, provider responses and URLs.
    log.error({ ...context, errorType: errorType(error), captured: true }, "Captured exception");
  } catch {
    // Logging must not stop the alert.
  }
  // forwardOpsAlert never throws; the catch is belt and braces for the request path.
  return forwardOpsAlert(error, context, options).catch(() => ({ status: "failed" as const }));
}

/**
 * Whether an error forwarder is actually active: the email alert path (OPS_ALERT_EMAIL plus a mail
 * provider). A DSN (SENTRY_DSN / MONITORING_DSN) is still ignored: nothing consumes it, and
 * reporting "configured" for it would be a false assurance on /health.
 */
export function monitoringConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return opsAlertPathActive(env);
}

/** True when a DSN is set but nothing forwards errors to it (surfaced on /health). */
export function monitoringDsnIgnored(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.SENTRY_DSN || env.MONITORING_DSN);
}
