/**
 * Report delivery executor (W5-A, R12-01, R12-10).
 *
 * A queued run is rendered server-side (PDF + XLSX), the files are stored on
 * company_report_delivery_artifacts, and one outbox email per recipient carries them.
 * The run status only ever says what actually happened:
 *
 *   queued → rendering → sent                      every recipient's email was accepted
 *                      → failed (reason)           render error or provider error; the outbox
 *                                                  retries with backoff (retry_scheduled_at)
 *                      → blocked (no_email_provider | no_recipients)   nothing was sent
 *
 * A failed run whose outbox messages later go out is reconciled to `sent` on read
 * (refreshReportDeliveryRuns). In-app notifications are an extra signal only.
 */
import { googleSheetsDeliveryAvailable } from "../../integrations/googleSheetsGate";
import { membershipInForceRaw } from "../firm/link-window";
import { filterRecipientsWithAccess } from "./recipient-access";
import { isNoRecipientsText } from "./recipient-cleanup";
import crypto from "crypto";
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { db, pool } from "../../db";
import {
  companyReportDeliveryArtifacts,
  companyReportDeliveryRuns,
  companyReportDeliverySubscriptions,
  emailOutbox,
  type CompanyReportDeliveryArtifact,
  type CompanyReportDeliveryRun,
} from "../../../shared/schema";
import { activeProviderName, deliverOutboxMessage, enqueueEmail } from "../../outbox";
import { EMAIL_NOT_SET_UP_RUN_ERROR } from "../../../shared/notification-copy";
import { PRODUCT_NAME } from "../../../shared/product-brand";
import { renderServerCopy, reportDeliveryEmailCopy } from "../../../shared/server-copy";
import { createLogger } from "../../config/logger";
import { DomainError } from "../../errors";
import {
  auditScheduledSendBlocked,
  canCompanySendExternalEmail,
} from "../security/scheduled-send-gate";
import { getObject, hasDurableObjectStore, putObject } from "../fileStorage";
import { buildDeliveryPack, deliveryPeriod, type RenderedFile } from "./pack";
import { STATEMENT_TITLES } from "./statements";
import { deliveryPlanTitle, deliveryReportName } from "./model";

// Defined in model.ts (pack.ts needs them too); re-exported so existing imports keep working.
export { deliveryPlanTitle, deliveryReportName };

const log = createLogger("report-delivery-executor");

export type ReportDeliveryRunStatus =
  | "queued"
  | "rendering"
  | "sent"
  | "failed"
  | "blocked"
  | "cancelled";

export type ReportDeliveryBlockedReason =
  | "no_email_provider"
  | "no_recipients"
  | "handoff_review"
  | "email_unverified";

/** The slice of a delivery plan the executor needs (see report-delivery.service). */
export interface DeliveryPlanInput {
  id: string;
  persona: "owner" | "freelancer" | "accountant";
  title: string;
  cadence: string;
  recipients: string;
  channel: string;
  reports: Array<{ id: string; name: string }>;
}

const EMAIL_RE = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;
const MAX_RECIPIENTS = 10;

/** Email addresses written in a recipients setting ("a@x.ae, b@y.ae"). */
export function parseRecipientEmails(value: string | null | undefined): string[] {
  if (!value) return [];
  const out: string[] = [];
  for (const raw of value.split(/[\s,;]+/)) {
    const email = raw.trim().replace(/^<|>$/g, "").toLowerCase();
    if (EMAIL_RE.test(email) && !out.includes(email)) out.push(email);
  }
  return out.slice(0, MAX_RECIPIENTS);
}

const PERSONA_ROLES: Record<DeliveryPlanInput["persona"], string[]> = {
  owner: ["owner", "admin"],
  freelancer: ["owner", "admin"],
  accountant: ["accountant", "owner"],
};

/**
 * Recipients: addresses written in the subscription's recipients setting, else the
 * company members whose role matches the subscription persona.
 */
export async function resolveDeliveryRecipients(
  companyId: string,
  plan: Pick<DeliveryPlanInput, "persona" | "recipients">
): Promise<string[]> {
  // An emptied list means nobody, never the default audience.
  if (isNoRecipientsText(plan.recipients)) return [];
  const explicit = parseRecipientEmails(plan.recipients);
  if (explicit.length) {
    const kept = await filterRecipientsWithAccess(companyId, explicit);
    if (kept.length < explicit.length) {
      log.info({ companyId, dropped: explicit.length - kept.length }, "Report recipients dropped");
    }
    return kept;
  }
  const roles = PERSONA_ROLES[plan.persona] ?? ["owner"];
  const { rows } = await pool.query(
    `SELECT DISTINCT lower(u.email) AS email
       FROM company_users cu JOIN users u ON u.id = cu.user_id
      WHERE cu.company_id = $1 AND cu.role = ANY($2::text[]) AND u.email IS NOT NULL
        AND ${membershipInForceRaw("cu")}
      ORDER BY 1 LIMIT ${MAX_RECIPIENTS}`,
    [companyId, roles]
  );
  return rows.map((r: { email: string }) => r.email).filter((e: string) => EMAIL_RE.test(e));
}

// Google Sheets availability: one gated predicate (server/integrations/googleSheetsGate.ts).
export { googleSheetsDeliveryAvailable };

export function channelMentionsGoogleSheets(channel: string | null | undefined): boolean {
  return /google\s*sheets|\bsheets?\b/i.test(channel ?? "");
}

async function updateRun(
  companyId: string,
  runId: string,
  patch: Partial<typeof companyReportDeliveryRuns.$inferInsert>
): Promise<CompanyReportDeliveryRun> {
  const [row] = await db
    .update(companyReportDeliveryRuns)
    .set({ ...patch, updatedAt: new Date() })
    .where(
      and(
        eq(companyReportDeliveryRuns.companyId, companyId),
        eq(companyReportDeliveryRuns.id, runId)
      )
    )
    .returning();
  return row as CompanyReportDeliveryRun;
}

/**
 * T-1055: a worker writes only to a run it still owns. The run is `rendering` while its worker
 * is alive; the interrupted-run recovery turns it `failed`, after which a retry may be sending
 * the same pack, so a slow worker that carries on must stop. Returns null when ownership was lost.
 */
async function updateOwnedRun(
  companyId: string,
  runId: string,
  patch: Partial<typeof companyReportDeliveryRuns.$inferInsert>,
  snapshotMerge?: Record<string, unknown>
): Promise<CompanyReportDeliveryRun | null> {
  const [row] = await db
    .update(companyReportDeliveryRuns)
    .set({
      ...patch,
      ...(snapshotMerge
        ? {
            snapshot: sql`${companyReportDeliveryRuns.snapshot} || ${JSON.stringify(snapshotMerge)}::jsonb`,
          }
        : {}),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(companyReportDeliveryRuns.companyId, companyId),
        eq(companyReportDeliveryRuns.id, runId),
        eq(companyReportDeliveryRuns.status, "rendering")
      )
    )
    .returning();
  return (row as CompanyReportDeliveryRun | undefined) ?? null;
}

/** The final write of a worker: guarded by ownership; a lost run is returned as it now stands. */
async function finishRun(
  companyId: string,
  runId: string,
  patch: Partial<typeof companyReportDeliveryRuns.$inferInsert>
): Promise<CompanyReportDeliveryRun> {
  const owned = await updateOwnedRun(companyId, runId, patch);
  if (owned) return owned;
  log.warn({ companyId, runId }, "Report delivery run changed under its worker; result dropped");
  const [current] = await db
    .select()
    .from(companyReportDeliveryRuns)
    .where(
      and(
        eq(companyReportDeliveryRuns.companyId, companyId),
        eq(companyReportDeliveryRuns.id, runId)
      )
    )
    .limit(1);
  return current as CompanyReportDeliveryRun;
}

async function storeArtifacts(
  companyId: string,
  runId: string,
  files: RenderedFile[]
): Promise<void> {
  for (const f of files) {
    const sha256 = crypto.createHash("sha256").update(f.content).digest("hex");
    // S5: bytes go to durable object storage when it is configured (S3 / Blob); the row keeps
    // only the key. Without object storage (dev/test) the bytes stay in the row (bytea).
    let storageKey: string | null = null;
    if (hasDurableObjectStore()) {
      storageKey = await putObject(
        "report-artifacts",
        `${companyId}/${runId}/${sha256.slice(0, 16)}-${f.filename}`.replace(/\//g, "_"),
        f.content,
        f.contentType
      );
    }
    await db.insert(companyReportDeliveryArtifacts).values({
      companyId,
      runId,
      kind: f.kind,
      filename: f.filename,
      contentType: f.contentType,
      sizeBytes: f.content.length,
      sha256,
      content: storageKey ? null : f.content,
      storageKey,
    });
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** The email language follows the company locale (as the attachments do); anything but "ar" is English. */
const emailLocale = (locale: string | null | undefined): "en" | "ar" =>
  locale === "ar" ? "ar" : "en";

/** Subject of a delivery email in the company locale. */
export function deliveryEmailSubject(input: {
  locale: string | null | undefined;
  planTitle: string;
  companyName: string;
  periodLabel: string;
}): string {
  const copy = reportDeliveryEmailCopy(input.locale, { productName: PRODUCT_NAME });
  return `${input.planTitle} – ${input.companyName} – ${copy.subjectPeriodPrefix}${input.periodLabel}`;
}

/** HTML and plain-text body of a delivery email in the company locale. */
export function deliveryEmailBody(input: {
  locale: string | null | undefined;
  plan: Pick<DeliveryPlanInput, "title">;
  companyName: string;
  periodLabel: string;
  rendered: string[];
  openInApp: string[];
}): { html: string; text: string } {
  const copy = reportDeliveryEmailCopy(input.locale, { productName: PRODUCT_NAME });
  const list = (items: string[]) => items.map((i) => `<li>${escapeHtml(i)}</li>`).join("");
  const inner = `<p>${escapeHtml(input.plan.title)}${copy.introFor}${escapeHtml(input.companyName)} (${escapeHtml(
    input.periodLabel
  )}).</p>
<p>${copy.attachedHtml}</p><ul>${list(input.rendered)}</ul>${
    input.openInApp.length ? `<p>${copy.openInApp}</p><ul>${list(input.openInApp)}</ul>` : ""
  }<p>${copy.figuresNote}</p>`;
  const html = copy.rtl ? `<div dir="rtl" lang="ar">${inner}</div>` : inner;
  const text = [
    `${input.plan.title}${copy.introFor}${input.companyName} (${input.periodLabel}).`,
    copy.attachedText,
    ...input.rendered.map((r) => `- ${r}`),
    ...(input.openInApp.length ? [copy.openInApp, ...input.openInApp.map((r) => `- ${r}`)] : []),
  ].join("\n");
  return { html, text };
}

/**
 * Render, store and email one run. Never throws for delivery problems: the returned run
 * carries the truthful status and reason.
 */
export async function executeReportDeliveryRun(input: {
  companyId: string;
  runId: string;
  plan: DeliveryPlanInput;
  now?: Date;
  /** Recipients that already received this pack in an earlier attempt (a retry skips them). */
  skipRecipients?: string[];
}): Promise<CompanyReportDeliveryRun> {
  try {
    return await executeRun(input);
  } catch (err) {
    log.error({ err, companyId: input.companyId, runId: input.runId }, "Report delivery failed");
    return finishRun(input.companyId, input.runId, {
      status: "failed",
      errorMessage: renderServerCopy("reportDelivery.run.failed", {
        reason: (err as Error).message,
      }).slice(0, 1000),
    });
  }
}

/** Record the in-app notification that accompanied a run. */
export async function setRunNotification(
  companyId: string,
  runId: string,
  notificationId: string
): Promise<CompanyReportDeliveryRun> {
  return updateRun(companyId, runId, { notificationId });
}

async function executeRun(input: {
  companyId: string;
  runId: string;
  plan: DeliveryPlanInput;
  now?: Date;
  skipRecipients?: string[];
}): Promise<CompanyReportDeliveryRun> {
  const { companyId, runId, plan } = input;
  // Only a run that is still `queued` may be started: anything else was taken over or finished.
  const [started] = await db
    .update(companyReportDeliveryRuns)
    .set({ status: "rendering", errorMessage: null, blockedReason: null, updatedAt: new Date() })
    .where(
      and(
        eq(companyReportDeliveryRuns.companyId, companyId),
        eq(companyReportDeliveryRuns.id, runId),
        eq(companyReportDeliveryRuns.status, "queued")
      )
    )
    .returning();
  if (!started) {
    log.warn({ companyId, runId }, "Report delivery run is no longer queued; not started");
    return finishRun(companyId, runId, {});
  }

  let recipients: string[];
  try {
    recipients = await resolveDeliveryRecipients(companyId, plan);
  } catch (err) {
    return finishRun(companyId, runId, {
      status: "failed",
      errorMessage: renderServerCopy("reportDelivery.run.recipientsFailed", {
        reason: (err as Error).message,
      }).slice(0, 1000),
    });
  }

  // A retry sends only to those who have not received the pack yet (never twice to anyone).
  const skip = new Set((input.skipRecipients ?? []).map((e) => e.toLowerCase()));
  const alreadyDelivered = recipients.filter((e) => skip.has(e.toLowerCase()));
  recipients = recipients.filter((e) => !skip.has(e.toLowerCase()));
  // The intended recipients are stored before anything is queued, so a run that queued only some
  // of them can never be reconciled to `sent` (see refreshReportDeliveryRuns).
  const intended = await updateOwnedRun(
    companyId,
    runId,
    { recipientAddresses: recipients },
    { intendedRecipients: recipients, alreadyDelivered }
  );
  if (!intended) return finishRun(companyId, runId, {});
  if (recipients.length === 0 && alreadyDelivered.length > 0) {
    return finishRun(companyId, runId, {
      status: "sent",
      sentAt: new Date(),
      errorMessage: null,
      retryScheduledAt: null,
    });
  }

  const period = deliveryPeriod(plan.cadence, input.now);
  let pack: Awaited<ReturnType<typeof buildDeliveryPack>>;
  try {
    pack = await buildDeliveryPack({
      companyId,
      title: plan.title,
      reportIds: plan.reports.map((r) => r.id),
      period,
    });
    await storeArtifacts(companyId, runId, pack.files);
  } catch (err) {
    log.error({ err, companyId, runId }, "Report pack render failed");
    return finishRun(companyId, runId, {
      status: "failed",
      errorMessage: renderServerCopy("reportDelivery.run.renderFailed", {
        reason: (err as Error).message,
      }).slice(0, 1000),
    });
  }

  // Rendering can be slow: show the run is alive, and stop if it was taken from this worker.
  if (!(await updateOwnedRun(companyId, runId, {}))) return finishRun(companyId, runId, {});

  const renderedAt = new Date();
  const base = {
    renderedAt,
    artifactCount: pack.files.length,
    recipientAddresses: recipients,
  };

  if (recipients.length === 0) {
    return finishRun(companyId, runId, {
      ...base,
      status: "blocked",
      blockedReason: "no_recipients",
      errorMessage: renderServerCopy("reportDelivery.run.noRecipients"),
    });
  }

  if (!activeProviderName()) {
    // D2b: the run (shown in-app) carries user copy; the configuration detail stays in the log.
    log.warn(
      { companyId, runId },
      "Report delivery blocked: no email provider configured (set RESEND_API_KEY or SMTP_HOST/SMTP_USER/SMTP_PASS)"
    );
    return finishRun(companyId, runId, {
      ...base,
      status: "blocked",
      blockedReason: "no_email_provider",
      errorMessage: EMAIL_NOT_SET_UP_RUN_ERROR,
    });
  }

  // T-361: scheduled and manual runs email customers/recipients in the company's name, so they
  // follow the route gate. The subscription's creator is checked, else the company owner.
  const [subscription] = await db
    .select({ createdBy: companyReportDeliverySubscriptions.createdBy })
    .from(companyReportDeliverySubscriptions)
    .where(
      and(
        eq(companyReportDeliverySubscriptions.companyId, companyId),
        eq(companyReportDeliverySubscriptions.subscriptionId, plan.id)
      )
    )
    .limit(1);
  const gate = await canCompanySendExternalEmail(companyId, {
    creatorUserId: subscription?.createdBy ?? null,
  });
  if (!gate.allowed) {
    await auditScheduledSendBlocked({
      companyId,
      decision: gate,
      source: "report_delivery",
      entityType: "report_delivery_run",
      entityId: runId,
    });
    return finishRun(companyId, runId, {
      ...base,
      status: "blocked",
      blockedReason: "email_unverified",
      errorMessage: renderServerCopy("reportDelivery.run.emailUnverified"),
    });
  }

  let sheetsNote: string | null = null;
  if (channelMentionsGoogleSheets(plan.channel) && googleSheetsDeliveryAvailable()) {
    try {
      const { exportCustomDataToSheet } = await import("../../integrations/googleSheets");
      const copy = await exportCustomDataToSheet(
        `${plan.title} ${period.to}`,
        pack.reports.flatMap((report) =>
          report.tables.map((t, i) => ({
            name: `${report.title.en}${i ? ` ${i + 1}` : ""}`.slice(0, 90),
            headers: t.columns.map((c) => c.header.en),
            rows: t.rows.map((r) => t.columns.map((c) => r.cells[c.key] ?? null)),
          }))
        )
      );
      sheetsNote = renderServerCopy("reportDelivery.run.sheetsCopy", { url: copy.url });
    } catch (err) {
      sheetsNote = renderServerCopy("reportDelivery.run.sheetsFailed", {
        reason: (err as Error).message,
      });
    }
  }

  const periodText = `${period.from} – ${period.to}`;
  const locale = emailLocale(pack.company.locale);
  const emailTitle = deliveryPlanTitle(locale, plan.id, plan.title);
  const subject = deliveryEmailSubject({
    locale,
    planTitle: emailTitle,
    companyName: pack.company.name,
    periodLabel: periodText,
  });
  const body = deliveryEmailBody({
    locale,
    plan: { title: emailTitle },
    companyName: pack.company.name,
    periodLabel: periodText,
    rendered: pack.statementKinds.map((k) => STATEMENT_TITLES[k][locale]),
    openInApp: pack.coverage
      .filter((c) => c.status === "open_in_app")
      .map((c) => deliveryReportName(locale, c.reportId, c.name)),
  });

  const outboxIds: string[] = [];
  const statuses: string[] = [];
  const errors: string[] = [];
  for (const to of recipients) {
    try {
      // The ownership check and the queueing are one short transaction: the check's UPDATE holds
      // the run's row until the message is queued, so the interrupted-run recovery (which updates
      // the same row) either runs first, and this worker stops, or waits and sees a fresh
      // updated_at. Delivery itself happens after the commit.
      const queued = await db.transaction(async (tx) => {
        const [owned] = await tx
          .update(companyReportDeliveryRuns)
          .set({ updatedAt: new Date() })
          .where(
            and(
              eq(companyReportDeliveryRuns.companyId, companyId),
              eq(companyReportDeliveryRuns.id, runId),
              eq(companyReportDeliveryRuns.status, "rendering")
            )
          )
          .returning({ id: companyReportDeliveryRuns.id });
        if (!owned) return null;
        return enqueueEmail(
          {
            to,
            subject,
            html: body.html,
            text: body.text,
            companyId,
            category: "report_delivery",
            relatedEntityType: "report_delivery_run",
            relatedEntityId: runId,
            idempotencyKey: `report-delivery:${runId}:${to}`,
            attachments: pack.files.map((f) => ({
              filename: f.filename,
              contentType: f.contentType,
              content: f.content,
            })),
          },
          tx as unknown as typeof db
        );
      });
      if (!queued) {
        log.warn({ companyId, runId }, "Report delivery run lost to recovery; worker stops");
        return finishRun(companyId, runId, {});
      }
      outboxIds.push(queued.id);
      const attempt = (await deliverOutboxMessage(queued.id)) ?? queued;
      statuses.push(attempt.status);
      if (attempt.error)
        errors.push(
          renderServerCopy("reportDelivery.run.recipientFailed", {
            recipient: to,
            reason: attempt.error,
          })
        );
    } catch (err) {
      statuses.push("failed");
      errors.push(
        renderServerCopy("reportDelivery.run.recipientFailed", {
          recipient: to,
          reason: (err as Error).message,
        })
      );
    }
  }

  const allSent = statuses.every((s) => s === "sent" || s === "delivered");
  if (allSent) {
    return finishRun(companyId, runId, {
      ...base,
      outboxMessageIds: outboxIds,
      status: "sent",
      sentAt: new Date(),
      errorMessage: sheetsNote,
      retryScheduledAt: null,
    });
  }
  if (statuses.every((s) => s === "blocked_no_provider")) {
    return finishRun(companyId, runId, {
      ...base,
      outboxMessageIds: outboxIds,
      status: "blocked",
      blockedReason: "no_email_provider",
      errorMessage: EMAIL_NOT_SET_UP_RUN_ERROR,
    });
  }
  const retryAt = await nextOutboxRetry(outboxIds);
  return finishRun(companyId, runId, {
    ...base,
    outboxMessageIds: outboxIds,
    status: "failed",
    errorMessage: (
      errors.join("; ") || renderServerCopy("reportDelivery.run.providerRejected")
    ).slice(0, 1000),
    retryScheduledAt: retryAt,
  });
}

async function nextOutboxRetry(ids: string[]): Promise<Date | null> {
  if (!ids.length) return null;
  const rows = await db
    .select({ status: emailOutbox.status, nextAttemptAt: emailOutbox.nextAttemptAt })
    .from(emailOutbox)
    .where(inArray(emailOutbox.id, ids));
  const retrying = rows
    .filter((r: { status: string }) => r.status === "retrying")
    .map((r: { nextAttemptAt: Date }) => new Date(r.nextAttemptAt).getTime());
  return retrying.length ? new Date(Math.min(...retrying)) : null;
}

/**
 * Reconcile failed/blocked runs with their outbox rows: once every message is sent the
 * run becomes `sent`; when every remaining message is dead the retry is cleared.
 */
export async function refreshReportDeliveryRuns<T extends CompanyReportDeliveryRun>(
  runs: T[]
): Promise<T[]> {
  const stale = runs.filter(
    (r) =>
      (r.status === "failed" || r.status === "blocked") && (r.outboxMessageIds ?? []).length > 0
  );
  if (!stale.length) return runs;
  const ids = stale.flatMap((r) => r.outboxMessageIds ?? []);
  const rows = await db
    .select({
      id: emailOutbox.id,
      status: emailOutbox.status,
      sentAt: emailOutbox.sentAt,
      toAddress: emailOutbox.toAddress,
    })
    .from(emailOutbox)
    .where(inArray(emailOutbox.id, ids));
  const byId = new Map(
    rows.map((r: { id: string; status: string; sentAt: Date | null; toAddress: string }) => [
      r.id,
      r,
    ])
  );
  const updated = new Map<string, T>();
  for (const run of stale) {
    const msgs = (run.outboxMessageIds ?? []).map((id) => byId.get(id)).filter(Boolean) as Array<{
      status: string;
      sentAt: Date | null;
      toAddress: string;
    }>;
    const isSent = (m: { status: string }) => m.status === "sent" || m.status === "delivered";
    // T-1055: runs made since record who they were meant for before queueing. Such a run is `sent`
    // only when every one of them has a sent message; runs from before keep the old rule.
    const intended = readIntendedRecipients(run.snapshot);
    const everyoneSent = intended
      ? intended.every((to) => msgs.some((m) => isSent(m) && m.toAddress.toLowerCase() === to))
      : true;
    if (msgs.length && msgs.every(isSent) && everyoneSent) {
      const row = await updateRun(run.companyId, run.id, {
        status: "sent",
        sentAt: msgs[0].sentAt ?? new Date(),
        errorMessage: null,
        blockedReason: null,
        retryScheduledAt: null,
      });
      updated.set(run.id, row as T);
    } else if (
      run.retryScheduledAt &&
      msgs.every((m) => m.status === "dead" || m.status === "sent")
    ) {
      const row = await updateRun(run.companyId, run.id, { retryScheduledAt: null });
      updated.set(run.id, row as T);
    }
  }
  return runs.map((r) => updated.get(r.id) ?? r);
}

/** A queued or rendering run not touched for this long is taken to have been cut off (crash, restart). */
export const REPORT_RUN_INTERRUPTED_AFTER_MS = 30 * 60_000;

/**
 * T-1055: a run is created before anything is rendered or emailed, so a crash right after the
 * claim leaves it `queued`/`rendering` forever. Such a run is marked `failed` with a visible
 * reason: the scheduler then holds the subscription on it (handoff rule) and a person can retry
 * it. Nothing is re-sent here: if the crash came after some emails were queued, the outbox rows
 * are attached to the run and the usual reconciliation turns it `sent` once they are delivered.
 * Prefers not sending over sending twice.
 */
export async function recoverInterruptedReportDeliveryRuns(
  companyId: string,
  now = new Date()
): Promise<number> {
  const cutoff = new Date(now.getTime() - REPORT_RUN_INTERRUPTED_AFTER_MS);
  const flight = ["queued", "rendering"];
  const stale = await db
    .select({ id: companyReportDeliveryRuns.id })
    .from(companyReportDeliveryRuns)
    .where(
      and(
        eq(companyReportDeliveryRuns.companyId, companyId),
        inArray(companyReportDeliveryRuns.status, flight),
        lt(companyReportDeliveryRuns.updatedAt, cutoff)
      )
    );
  let recovered = 0;
  for (const { id } of stale) {
    const outbox = await db
      .select({ id: emailOutbox.id })
      .from(emailOutbox)
      .where(
        and(
          eq(emailOutbox.companyId, companyId),
          eq(emailOutbox.relatedEntityType, "report_delivery_run"),
          eq(emailOutbox.relatedEntityId, id)
        )
      );
    const [row] = await db
      .update(companyReportDeliveryRuns)
      .set({
        status: "failed",
        errorMessage: renderServerCopy("reportDelivery.run.interrupted"),
        outboxMessageIds: outbox.map((o: { id: string }) => o.id),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(companyReportDeliveryRuns.companyId, companyId),
          eq(companyReportDeliveryRuns.id, id),
          inArray(companyReportDeliveryRuns.status, flight),
          lt(companyReportDeliveryRuns.updatedAt, cutoff)
        )
      )
      .returning();
    if (!row) continue;
    recovered += 1;
    log.warn({ companyId, runId: id }, "Report delivery run was interrupted; marked failed");
    if (outbox.length) await refreshReportDeliveryRuns([row as CompanyReportDeliveryRun]);
  }
  return recovered;
}

/** Lower-cased intended recipients stored on a run before it queued anything; undefined for older runs. */
function readIntendedRecipients(snapshot: unknown): string[] | undefined {
  const value = (snapshot as { intendedRecipients?: unknown } | null | undefined)
    ?.intendedRecipients;
  if (!Array.isArray(value)) return undefined;
  return value.filter((v): v is string => typeof v === "string").map((v) => v.toLowerCase());
}

export async function listRunArtifacts(
  companyId: string,
  runId: string
): Promise<Array<Omit<CompanyReportDeliveryArtifact, "content" | "storageKey">>> {
  return db
    .select({
      id: companyReportDeliveryArtifacts.id,
      companyId: companyReportDeliveryArtifacts.companyId,
      runId: companyReportDeliveryArtifacts.runId,
      kind: companyReportDeliveryArtifacts.kind,
      filename: companyReportDeliveryArtifacts.filename,
      contentType: companyReportDeliveryArtifacts.contentType,
      sizeBytes: companyReportDeliveryArtifacts.sizeBytes,
      sha256: companyReportDeliveryArtifacts.sha256,
      createdAt: companyReportDeliveryArtifacts.createdAt,
    })
    .from(companyReportDeliveryArtifacts)
    .where(
      and(
        eq(companyReportDeliveryArtifacts.companyId, companyId),
        eq(companyReportDeliveryArtifacts.runId, runId)
      )
    );
}

export async function getRunArtifact(
  companyId: string,
  runId: string,
  artifactId: string
): Promise<(CompanyReportDeliveryArtifact & { content: Buffer }) | undefined> {
  const [row] = await db
    .select()
    .from(companyReportDeliveryArtifacts)
    .where(
      and(
        eq(companyReportDeliveryArtifacts.companyId, companyId),
        eq(companyReportDeliveryArtifacts.runId, runId),
        eq(companyReportDeliveryArtifacts.id, artifactId)
      )
    )
    .limit(1);
  if (!row) return undefined;
  const artifact = row as CompanyReportDeliveryArtifact;
  if (artifact.storageKey) {
    const stored = await getObject(artifact.storageKey);
    if (!stored) {
      throw new DomainError(
        "ARTIFACT_STORAGE_UNAVAILABLE",
        503,
        { storageKey: artifact.storageKey },
        "The report file could not be read from file storage."
      );
    }
    if (crypto.createHash("sha256").update(stored.buffer).digest("hex") !== artifact.sha256) {
      throw new DomainError(
        "ARTIFACT_INTEGRITY_FAILED",
        409,
        undefined,
        "The stored report file does not match its checksum."
      );
    }
    return { ...artifact, content: stored.buffer };
  }
  const content = artifact.content;
  return { ...artifact, content: Buffer.isBuffer(content) ? content : Buffer.from(content ?? []) };
}
