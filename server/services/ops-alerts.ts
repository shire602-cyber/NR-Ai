// Operator alert forwarder (P08): turns a captured error into an email to the people named in
// OPS_ALERT_EMAIL, through the durable outbox (nothing is sent without a provider). No third-party
// error processor is involved.
//
// Rules: never throws into the caller, never alerts on its own alert emails, throttles per
// fingerprint and globally, and only puts a redacted summary in the body (no request data, no
// recipient addresses, no stack lines beyond the first few, no secrets).

import { createHash, randomUUID } from "node:crypto";
import { createLogger } from "../config/logger";
import { activeProviderName } from "../outbox/providers";

const log = createLogger("ops-alerts");

/** Outbox category of every alert email (also the recursion guard). */
export const OPS_ALERT_CATEGORY = "ops-alert";
export const OPS_ALERT_FINGERPRINT_WINDOW_MS = 15 * 60 * 1000;
export const OPS_ALERT_GLOBAL_CAP_PER_HOUR = 20;
export const OPS_ALERT_DRILL_CAP_PER_HOUR = 3;
const MAX_RECIPIENTS = 5;
const MAX_FINGERPRINTS = 500;
const MAX_STACK_FRAMES = 3;

export interface OpsAlertContext {
  requestId?: string | null;
  method?: string;
  route?: string;
  operational?: boolean;
  unhandled?: boolean;
  source?: "unhandledRejection" | "uncaughtException";
  fatal?: boolean;
  jobName?: string;
  messageKind?: string;
  code?: string;
  /** A short operator-safe summary (counts and ages only). Dropped unless plain text. */
  note?: string;
}

export interface OpsAlertOptions {
  /** The controlled test incident: skips the fingerprint window, uses its own hourly cap. */
  drill?: boolean;
  /** Marks the alert as a drill in the subject and body. */
  test?: boolean;
}

export type OpsAlertOutcome =
  | { status: "queued"; outboxIds: string[] }
  | { status: "inactive"; reason: "no_recipients" | "no_provider" }
  | { status: "skipped"; reason: "self_alert" }
  | { status: "throttled"; reason: "fingerprint" | "global_cap" | "drill_cap" }
  | { status: "failed" };

/** Parse OPS_ALERT_EMAIL: trimmed, lower-cased, deduped, plausible addresses only. */
export function parseOpsAlertRecipients(raw: string | undefined | null): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const a = part.trim().toLowerCase();
    if (/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(a)) seen.add(a);
    if (seen.size >= MAX_RECIPIENTS) break;
  }
  return [...seen];
}

/** True only when a recipient is named and a mail provider exists (otherwise nothing could arrive). */
export function opsAlertPathActive(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseOpsAlertRecipients(env.OPS_ALERT_EMAIL).length > 0 && activeProviderName() !== null;
}

// ─── Throttle ───────────────────────────────────────────────────────────────

/**
 * In-process throttle. The repo's shared throttle store (Redis, via buildLimiter) is an HTTP
 * request limiter keyed by client; an alert has no request, so this is a per-process LRU plus an
 * hourly cap. The outbox idempotency key adds a cross-process per-window dedupe.
 */
export interface ThrottleToken {
  fingerprint: string;
  at: number;
  drill: boolean;
  prev: number | undefined;
}

export class AlertThrottle {
  private readonly seen = new Map<string, number>();
  private globalTimes: number[] = [];
  private drillTimes: number[] = [];

  constructor(
    private readonly windowMs = OPS_ALERT_FINGERPRINT_WINDOW_MS,
    private readonly globalCap = OPS_ALERT_GLOBAL_CAP_PER_HOUR,
    private readonly maxFingerprints = MAX_FINGERPRINTS,
    private readonly drillCap = OPS_ALERT_DRILL_CAP_PER_HOUR
  ) {}

  /**
   * Records the alert when allowed. A drill skips the fingerprint window and counts against its
   * own small hourly cap, never the real-alert cap. Call release(token) when the alert is not
   * queued after all.
   */
  tryAcquire(
    fingerprint: string,
    now = Date.now(),
    drill = false
  ):
    | { ok: true; token: ThrottleToken }
    | { ok: false; reason: "fingerprint" | "global_cap" | "drill_cap" } {
    const hour = 60 * 60 * 1000;
    this.globalTimes = this.globalTimes.filter((t) => now - t < hour);
    this.drillTimes = this.drillTimes.filter((t) => now - t < hour);
    if (drill) {
      if (this.drillTimes.length >= this.drillCap) return { ok: false, reason: "drill_cap" };
      this.drillTimes.push(now);
      return { ok: true, token: { fingerprint, at: now, drill: true, prev: undefined } };
    }
    const last = this.seen.get(fingerprint);
    if (last !== undefined && now - last < this.windowMs) {
      return { ok: false, reason: "fingerprint" };
    }
    if (this.globalTimes.length >= this.globalCap) return { ok: false, reason: "global_cap" };
    this.globalTimes.push(now);
    this.seen.delete(fingerprint); // re-insert last so Map order is recency order
    this.seen.set(fingerprint, now);
    while (this.seen.size > this.maxFingerprints) {
      const oldest = this.seen.keys().next().value;
      if (oldest === undefined) break;
      this.seen.delete(oldest);
    }
    return { ok: true, token: { fingerprint, at: now, drill: false, prev: last } };
  }

  /** Give back the slot of an alert that was never queued, so a DB blip cannot silence the next one. */
  release(token: ThrottleToken): void {
    const list = token.drill ? this.drillTimes : this.globalTimes;
    const at = list.indexOf(token.at);
    if (at >= 0) list.splice(at, 1);
    if (token.drill) return;
    if (token.prev === undefined) this.seen.delete(token.fingerprint);
    else this.seen.set(token.fingerprint, token.prev);
  }

  reset(): void {
    this.seen.clear();
    this.globalTimes = [];
    this.drillTimes = [];
  }
}

const throttle = new AlertThrottle();

/** Tests only. */
export function resetOpsAlertThrottle(): void {
  throttle.reset();
}

// ─── Redaction ──────────────────────────────────────────────────────────────

/** Strips what must not leave the process in an alert: addresses, tokens, numbers, URL queries. */
export function redactText(input: string, max = 160): string {
  return input
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[^\s@<>"']+@[^\s@<>"']+/g, "[email]")
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "[token]")
    .replace(/\b(?:sk|pk|rk|re|whsec|ghp|xox[a-z])_?[A-Za-z0-9_-]{8,}\b/g, "[token]")
    .replace(/https?:\/\/[^\s)'"]+/gi, (u) => `${u.split(/[?#]/)[0]}`)
    .replace(/\b[A-Za-z0-9_-]{24,}\b/g, "[token]")
    .replace(/\b[A-Za-z]{0,4}\d{6,}[A-Za-z0-9]*\b/g, "[number]")
    .replace(/\b(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{14,}\b/g, "[id]")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, max);
}

function safeName(error: unknown): string {
  if (error instanceof Error) {
    const n = error.name;
    if (/^[A-Za-z][A-Za-z0-9_$]{0,59}$/.test(n)) return n;
    return "Error";
  }
  return typeof error;
}

/** A strict V8 frame: optional function, then path:line:col. Anything else is not a frame. */
const FRAME_LINE =
  /^at (?:async )?(?:(\S[^()]*?) \()?(?:file:\/\/\/?)?([^()\s]+):(\d{1,7}):(\d{1,7})\)?$/;

/**
 * First stack frames only, parsed: a validated function name plus repo-relative file:line. The
 * raw line is never emitted. Fails closed: frames are read only after the message header, and when
 * that header cannot be located (rewritten line endings, a stack without the message) there are
 * none, because a message can hold newlines and text that starts with "at ".
 */
export function safeStackFrames(error: unknown, max = MAX_STACK_FRAMES): string[] {
  if (!(error instanceof Error) || typeof error.stack !== "string") return [];
  let stack = error.stack;
  const msg = error.message;
  if (msg) {
    const at = stack.indexOf(msg);
    if (at < 0) return [];
    stack = stack.slice(at + msg.length);
  } else {
    // No message: the header is the first line, which must name the error.
    const nl = stack.indexOf("\n");
    if (nl < 0 || !stack.startsWith(error.name)) return [];
    stack = stack.slice(nl);
  }
  const frames: string[] = [];
  for (const line of stack.split("\n")) {
    const m = FRAME_LINE.exec(line.trim());
    if (!m) continue;
    const fn = m[1] && /^[\w$.<>]+$/.test(m[1]) ? m[1] : null;
    const path = m[2].replace(/\\/g, "/");
    const cut = /(?:^|\/)((?:server|shared|node_modules)\/.*)$/.exec(path);
    const file = cut ? cut[1] : (path.split("/").pop() ?? "");
    // "@" is allowed only after node_modules/ (scoped packages).
    const ok = file.startsWith("node_modules/")
      ? /^[\w$@./-]{1,200}$/.test(file.slice("node_modules/".length))
      : /^[\w$./-]{1,200}$/.test(file);
    if (!ok) continue;
    frames.push(`${fn ? `${fn} ` : ""}${file}:${m[3]}`);
    if (frames.length >= max) break;
  }
  return frames;
}

export function alertRevision(env: NodeJS.ProcessEnv = process.env): string {
  // Same sources as GET /api/version.
  return (
    env.VERCEL_GIT_COMMIT_SHA ||
    env.RAILWAY_GIT_COMMIT_SHA ||
    env.COMMIT_SHA ||
    env.APP_VERSION ||
    "unknown"
  );
}

export interface OpsAlertSummary {
  severity: "critical" | "error";
  errorName: string;
  message: string;
  code: string | null;
  requestId: string | null;
  where: string;
  frames: string[];
  revision: string;
  at: string;
  fingerprint: string;
}

/**
 * The only messages that may appear in an alert: fixed strings written in this codebase. Any other
 * message can embed SQL parameters (drizzle's "Failed query: ... params: ..."), provider replies or
 * user input, and no pattern-based scrub catches all of that. Detail stays in the server log.
 */
export const OPS_TEST_INCIDENT_MESSAGE = "Controlled test incident (no action needed)";
const STATIC_MESSAGES = new Set([
  OPS_TEST_INCIDENT_MESSAGE,
  "Email outbox row dead",
  // MISSING_TAX_MESSAGE in stripe.service.ts.
  "No Stripe tax is configured: subscription checkouts will charge no VAT. Set STRIPE_TAX_RATE_VAT or STRIPE_AUTOMATIC_TAX=true.",
]);

function hasCause(error: unknown): boolean {
  return error instanceof Error && (error as { cause?: unknown }).cause !== undefined;
}

/** What the email says. Pure, so redaction is testable without a database. */
export function summariseForAlert(
  error: unknown,
  context: OpsAlertContext = {},
  now = new Date(),
  env: NodeJS.ProcessEnv = process.env
): OpsAlertSummary {
  const errorName = safeName(error);
  const rawMessage =
    error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const where = context.jobName
    ? `job:${redactText(context.jobName, 80)}`
    : context.messageKind
      ? `outbox:${redactText(context.messageKind, 60)}`
      : context.source
        ? `process:${context.source}`
        : context.route
          ? `${context.method ? `${redactText(context.method, 10)} ` : ""}${redactText(context.route, 120)}`
          : "unknown";
  const fingerprint = createHash("sha256")
    .update(`${errorName}|${where}`)
    .digest("hex")
    .slice(0, 16);
  return {
    severity: context.fatal || context.source ? "critical" : "error",
    errorName,
    message:
      STATIC_MESSAGES.has(rawMessage) && !hasCause(error)
        ? rawMessage
        : typeof context.note === "string" && /^[A-Za-z0-9 ,.:()-]{1,160}$/.test(context.note)
          ? context.note
          : "",
    code:
      typeof context.code === "string" && /^[A-Z][A-Z0-9_]{2,60}$/.test(context.code)
        ? context.code
        : null,
    requestId:
      typeof context.requestId === "string" && /^[A-Za-z0-9-]{8,64}$/.test(context.requestId)
        ? context.requestId
        : null,
    where,
    frames: safeStackFrames(error),
    revision: alertRevision(env),
    at: now.toISOString(),
    fingerprint,
  };
}

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function renderAlertEmail(
  s: OpsAlertSummary,
  test: boolean
): { subject: string; text: string; html: string } {
  const prefix = test ? "[TEST] " : "";
  const subject = `${prefix}[${s.severity.toUpperCase()}] ${s.errorName} at ${s.where}`.slice(
    0,
    200
  );
  const lines = [
    test ? "This is a controlled test incident. No action is needed." : null,
    `Severity: ${s.severity}`,
    `Error: ${s.errorName}`,
    s.message ? `Message: ${s.message}` : null,
    s.code ? `Code: ${s.code}` : null,
    s.requestId ? `Request id: ${s.requestId}` : null,
    `Where: ${s.where}`,
    `Revision: ${s.revision}`,
    `Time (UTC): ${s.at}`,
    s.frames.length
      ? `Top frames:\n${s.frames.map((f) => `  ${f}`).join("\n")}`
      : "Top frames: none recognised",
  ].filter((l): l is string => l !== null);
  const text = lines.join("\n");
  const html = `<pre style="font-family:monospace;font-size:13px">${esc(text)}</pre>`;
  return { subject, text, html };
}

// ─── Forwarder ──────────────────────────────────────────────────────────────

/**
 * Queue an alert email for a captured error. Never throws: every failure is logged (not captured,
 * so a failing alert cannot trigger another alert).
 */
export async function forwardOpsAlert(
  error: unknown,
  context: OpsAlertContext = {},
  options: OpsAlertOptions = {}
): Promise<OpsAlertOutcome> {
  try {
    // An alert email that itself dies must not raise another alert.
    if (context.messageKind === OPS_ALERT_CATEGORY)
      return { status: "skipped", reason: "self_alert" };
    const recipients = parseOpsAlertRecipients(process.env.OPS_ALERT_EMAIL);
    if (recipients.length === 0) return { status: "inactive", reason: "no_recipients" };
    if (activeProviderName() === null) return { status: "inactive", reason: "no_provider" };

    const summary = summariseForAlert(error, context);
    const got = throttle.tryAcquire(summary.fingerprint, Date.now(), options.drill === true);
    if (!got.ok) return { status: "throttled", reason: got.reason };
    const token = got.token;
    try {
      const { subject, text, html } = renderAlertEmail(summary, options.test === true);
      // Lazy: the outbox imports monitoring, so a static import here would be a cycle.
      const { enqueueEmail } = await import("../outbox/outbox");
      const bucket = Math.floor(Date.now() / OPS_ALERT_FINGERPRINT_WINDOW_MS);
      const unique = options.drill ? randomUUID() : String(bucket);
      const outboxIds: string[] = [];
      for (const to of recipients) {
        const row = await enqueueEmail({
          to,
          subject,
          html,
          text,
          category: OPS_ALERT_CATEGORY,
          fromName: "Ticked alerts",
          idempotencyKey: `ops-alert:${summary.fingerprint}:${unique}:${to}`,
          maxAttempts: 4,
        });
        outboxIds.push(row.id);
      }
      return { status: "queued", outboxIds };
    } catch (err) {
      throttle.release(token);
      throw err;
    }
  } catch (err) {
    log.error({ err: err instanceof Error ? err.message : String(err) }, "Ops alert not queued");
    return { status: "failed" };
  }
}
