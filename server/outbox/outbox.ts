/**
 * Durable email outbox (W4-D: R16-08, R16-17, R13-33).
 *
 * Every email the app sends is first a row in email_outbox (with its attachments). Delivery is
 * attempted immediately when a provider is configured and then retried by the
 * "email.outboxDelivery" job with exponential backoff; after max_attempts the row is dead-lettered.
 * With no provider the row stays `blocked_no_provider` and nothing is ever reported as sent.
 *
 * Status lifecycle:
 *   queued → sending → sent → delivered | bounced | complained      (provider webhooks)
 *                    ↘ retrying → sending … → dead                   (after max_attempts)
 *   queued → blocked_no_provider → queued (when a provider appears, rows < 24h old)
 */
import { and, desc, eq, inArray, isNull, notInArray, sql, type AnyColumn } from "drizzle-orm";
import { db, pool } from "../db";
import {
  emailDeliveryEvents,
  emailOutbox,
  emailOutboxAttachments,
  notifications,
  customerPortalInvitations,
  oauthMailboxChallenges,
  type EmailOutboxRow,
  type EmailOutboxStatus,
} from "../../shared/schema";
import { createLogger } from "../config/logger";
import { MARKETING_BRAND } from "../../shared/marketing-brand";
import { captureException } from "../services/monitoring";
import { reconcileClientCommunication } from "./comms-reconcile";
import { RETIRED_BANK_NOTIFICATION_PREFIX } from "../../shared/notification-copy";
import { BANK_RECONCILIATION_COPY } from "../../shared/bank-reconciliation-copy";
import { refreshQueuedNotificationEmail } from "../services/notification-email-copy";
import {
  canDeliverCompanyNotification,
  containsRetiredNotificationCopy,
} from "../storage/notification-visibility";
import {
  NOTIFICATION_DIGEST_ENTITY,
  rebuildNotificationDigest,
} from "../services/notification-digest";
import {
  EmailTransportError,
  activeProviderName,
  resolveTransport,
  type OutgoingAttachment,
} from "./providers";

const log = createLogger("email-outbox");

export const DEFAULT_MAX_ATTEMPTS = 6;
export const OAUTH_MAILBOX_CHALLENGE_ENTITY = "oauth_mailbox_challenge";
const BASE_BACKOFF_MS = 60_000; // 1, 2, 4, 8, 16 min …
const MAX_BACKOFF_MS = 6 * 60 * 60 * 1000;
const LOCK_MS = 5 * 60 * 1000;
const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;
const notificationRecipientKey = /^notif:.+:([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})$/i;

export interface EnqueueEmailInput {
  to: string;
  subject: string;
  html: string;
  text?: string | null;
  cc?: string | null;
  replyTo?: string | null;
  fromName?: string | null;
  companyId?: string | null;
  category?: string;
  notificationDigest?: { userId: string; notificationIds: readonly string[] };
  relatedEntityType?: string | null;
  relatedEntityId?: string | null;
  attachments?: OutgoingAttachment[];
  /** Redact the body once delivered (password reset links, one-time codes). */
  sensitive?: boolean;
  /** Same key → same row (no duplicate email). */
  idempotencyKey?: string | null;
  maxAttempts?: number;
}

export interface OutboxResult {
  id: string;
  status: EmailOutboxStatus;
  provider: string | null;
  providerMessageId: string | null;
  error: string | null;
  /** True when an existing row was returned for the idempotency key. */
  duplicate?: boolean;
}

/** A message whose body carries a live link or code must not rest in the table unsent. */
function dropsBodyWhenUnsent(m: { category?: string | null; sensitive?: boolean | null }): boolean {
  // The e-invoicing approver link is also returned to the inviter by the API, so its row keeps
  // the body it needs to be retried when a provider appears.
  if (m.category === "einvoice_approver_link") return false;
  return m.category === "portal_invite" || m.sensitive === true;
}

export function backoffMs(attempts: number): number {
  return Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** Math.max(0, attempts - 1));
}

/**
 * A quota/auth retry does not use up max_attempts, so the token lifetime bounds it, by category
 * (not by `sensitive`): a password-reset link ("auth") lives 1h, a portal sign-in code
 * ("portal_login") 10 min, verification/lockout mail ("security") 48h, so 24h for the rest.
 * Retrying past the bound would send a dead link or an unrequested, expired code.
 */
export const MAX_THROTTLED_AGE_MS = 24 * 60 * 60 * 1000;
const THROTTLED_AGE_BY_CATEGORY: Record<string, number> = {
  auth: 60 * 60 * 1000,
  portal_login: 10 * 60 * 1000,
};

export function throttledAgeBoundMs(category: string | null | undefined): number {
  return (category && THROTTLED_AGE_BY_CATEGORY[category]) || MAX_THROTTLED_AGE_MS;
}

const AUTH_CAPTURE_INTERVAL_MS = 60 * 60 * 1000;
let lastAuthCaptureAt = 0;

/** At most one monitoring capture per hour for SMTP auth failures (every queued row would hit it). */
export function shouldCaptureAuthFailure(now = Date.now()): boolean {
  if (now - lastAuthCaptureAt < AUTH_CAPTURE_INTERVAL_MS) return false;
  lastAuthCaptureAt = now;
  return true;
}

/** Tests only: forget the last auth capture. */
export function resetAuthCaptureThrottle(): void {
  lastAuthCaptureAt = 0;
}

/**
 * What a failed attempt does to the row. A permanent error, or running out of max_attempts, is
 * dead. A quota/auth error (retryAfterMs set) is the mailbox's problem, not the message's: it
 * keeps the attempt count, waits at least retryAfterMs, and goes dead when the next try would fall
 * past createdAt + the category bound. A staff requeue resets attempts but not createdAt, so a
 * requeued row keeps its original bound (accepted).
 */
export function planDeliveryFailure(input: {
  err: unknown;
  previousAttempts: number;
  maxAttempts: number;
  createdAt: Date | null;
  category?: string | null;
  now?: number;
}): { dead: boolean; attempts: number; nextAttemptAt: Date; throttled: boolean } {
  const now = input.now ?? Date.now();
  const transportErr = input.err instanceof EmailTransportError ? input.err : null;
  const permanent = !!transportErr?.permanent;
  const retryAfterMs = !permanent ? (transportErr?.retryAfterMs ?? 0) : 0;
  const throttled = retryAfterMs > 0;
  const attempts = throttled ? input.previousAttempts : input.previousAttempts + 1;
  const wait = Math.max(backoffMs(Math.max(1, attempts)), retryAfterMs);
  const nextAttemptAt = new Date(now + wait);
  const tooOld =
    throttled &&
    !!input.createdAt &&
    nextAttemptAt.getTime() > input.createdAt.getTime() + throttledAgeBoundMs(input.category);
  const dead = permanent || tooOld || (!throttled && attempts >= input.maxAttempts);
  return { dead, attempts, nextAttemptAt, throttled };
}

/** Set on the first mailbox-wide failure of a tick so the rest of the tick does not log in again. */
interface TickBreaker {
  tripped?: { nextAttemptAt: Date; provider: string };
}

const ACCESS_CHECK_RETRY_MS = 5 * 60 * 1000;
const DEFERRED_DEAD_REASON = "Mailbox throttled past the message lifetime";

/** Move a claimed-but-unsent row to retrying (or dead past its bound) at the tripped time. */
async function deferClaimedRow(
  row: EmailOutboxRow,
  until: Date,
  provider: string
): Promise<OutboxResult> {
  const dead =
    !!row.createdAt &&
    until.getTime() > row.createdAt.getTime() + throttledAgeBoundMs(row.category);
  const [moved] = await db
    .update(emailOutbox)
    .set({
      status: dead ? "dead" : "retrying",
      nextAttemptAt: until,
      lockedUntil: null,
      deadAt: dead ? new Date() : null,
      ...(dead ? { lastError: DEFERRED_DEAD_REASON, provider } : {}),
      updatedAt: new Date(),
    })
    .where(and(eq(emailOutbox.id, row.id), eq(emailOutbox.status, "sending")))
    .returning();
  if (dead && moved) {
    await recordEvent(row.id, "dead", DEFERRED_DEAD_REASON, provider);
    await reconcileClientCommunication(row.id, "dead");
    // Same context as attempt()'s dead capture: the kind only, never an address or SMTP text.
    captureException(new Error("Email outbox row dead"), {
      messageKind: row.category ?? "unknown",
    });
  }
  if (moved) return toResult(moved as EmailOutboxRow);
  const [settled] = await db.select().from(emailOutbox).where(eq(emailOutbox.id, row.id));
  return toResult(settled as EmailOutboxRow);
}

function toResult(row: EmailOutboxRow, duplicate = false): OutboxResult {
  return {
    id: row.id,
    status: row.status as EmailOutboxStatus,
    provider: row.provider ?? null,
    providerMessageId: row.providerMessageId ?? null,
    error: row.lastError ?? null,
    ...(duplicate ? { duplicate: true } : {}),
  };
}

async function recordEvent(
  outboxId: string | null,
  eventType: string,
  detail?: string | null,
  provider?: string | null,
  providerMessageId?: string | null
): Promise<void> {
  try {
    await db.insert(emailDeliveryEvents).values({
      outboxId,
      eventType,
      detail: detail ? detail.slice(0, 2000) : null,
      provider: provider ?? null,
      providerMessageId: providerMessageId ?? null,
    });
  } catch (err) {
    log.warn({ err, outboxId, eventType }, "Could not record email delivery event");
  }
}

/** Insert a message (and its attachments). Never sends. */
/**
 * Reply-to stored on a row: the caller's value (null = none), else EMAIL_REPLY_TO, else the brand support
 * address, so replies to the (unread) sending mailbox reach a person.
 */
export function resolveReplyTo(callerValue: string | null | undefined): string | null {
  // null is an explicit opt-out (mail to our own inbox with no customer contact): no reply-to.
  if (callerValue === null) return null;
  const caller = callerValue?.trim();
  if (caller) return caller;
  return process.env.EMAIL_REPLY_TO?.trim() || MARKETING_BRAND.supportEmail;
}

export async function enqueueEmail(input: EnqueueEmailInput, executor = db): Promise<OutboxResult> {
  if (!input.to || !input.to.includes("@")) {
    throw new Error("enqueueEmail: a recipient address is required");
  }
  const attachments = input.attachments ?? [];
  const totalBytes = attachments.reduce((n, a) => n + a.content.length, 0);
  if (totalBytes > MAX_ATTACHMENT_BYTES) {
    throw new Error(`enqueueEmail: attachments exceed ${MAX_ATTACHMENT_BYTES} bytes`);
  }
  if (input.idempotencyKey) {
    const [existing] = await executor
      .select()
      .from(emailOutbox)
      .where(eq(emailOutbox.idempotencyKey, input.idempotencyKey));
    if (existing) return toResult(existing, true);
  }
  const provider = activeProviderName();
  const digest = input.notificationDigest;
  const insert = async (tx: typeof db) => {
    const now = new Date();
    const digestAt = digest ? now : undefined;
    const [inserted] = await tx
      .insert(emailOutbox)
      .values({
        companyId: input.companyId ?? null,
        toAddress: input.to.trim(),
        cc: input.cc ?? null,
        replyTo: resolveReplyTo(input.replyTo),
        fromName: input.fromName ?? null,
        subject: input.subject.slice(0, 998),
        // R5-9 / STEP5 N-1: with no provider a sensitive message (portal invitation, email
        // verification, password reset, sign-in code) is never sent by this row, so its live
        // link or code is not stored at all. A resend renders a fresh message with a fresh token.
        html: !provider && dropsBodyWhenUnsent(input) ? null : input.html,
        textBody: !provider && dropsBodyWhenUnsent(input) ? null : (input.text ?? null),
        category: input.category ?? "generic",
        relatedEntityType: digest ? NOTIFICATION_DIGEST_ENTITY : (input.relatedEntityType ?? null),
        relatedEntityId: digest?.userId ?? input.relatedEntityId ?? null,
        status: provider ? "queued" : "blocked_no_provider",
        nextAttemptAt: now,
        createdAt: now,
        updatedAt: now,
        maxAttempts: input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
        sensitive: input.sensitive === true,
        idempotencyKey: input.idempotencyKey ?? null,
        lastError: provider ? null : "No email provider configured (RESEND_API_KEY or SMTP_HOST)",
      })
      .onConflictDoNothing()
      .returning();
    if (!inserted) return null;
    if (digest && digestAt) {
      await tx
        .update(notifications)
        .set({ digestedAt: digestAt })
        .where(
          and(
            eq(notifications.userId, digest.userId),
            isNull(notifications.digestedAt),
            inArray(notifications.id, digest.notificationIds)
          )
        );
    }
    for (const a of attachments) {
      await tx.insert(emailOutboxAttachments).values({
        outboxId: inserted.id,
        filename: a.filename,
        contentType: a.contentType,
        content: a.content,
        sizeBytes: a.content.length,
      });
    }
    return inserted as EmailOutboxRow;
  };
  const row = executor === db ? await db.transaction(insert) : await insert(executor);
  if (!row) {
    // Lost an idempotency race: return the winner.
    const [existing] = await executor
      .select()
      .from(emailOutbox)
      .where(eq(emailOutbox.idempotencyKey, input.idempotencyKey ?? ""));
    return toResult(existing, true);
  }
  const eventType = row.status === "blocked_no_provider" ? "blocked" : "queued";
  if (executor === db) await recordEvent(row.id, eventType);
  else await executor.insert(emailDeliveryEvents).values({ outboxId: row.id, eventType });
  return toResult(row);
}

// A queued link can be superseded, revoked, or expire before a worker picks it up.
const isCurrentPortalInvite = sql`EXISTS (
  SELECT 1 FROM ${customerPortalInvitations} AS invite
  WHERE invite.id = ${emailOutbox.relatedEntityId} AND invite.last_outbox_id = ${emailOutbox.id}
    AND invite.status = 'pending' AND invite.expires_at > (now() AT TIME ZONE 'UTC')
)`;

// The challenge is deleted when consumed or when its permitted attempts are exhausted.
const isCurrentMailboxChallenge = sql`EXISTS (
  SELECT 1 FROM ${oauthMailboxChallenges} AS challenge
  WHERE challenge.id = ${emailOutbox.relatedEntityId}
    AND challenge.expires_at > (now() AT TIME ZONE 'UTC')
)`;

/** Claim rows for delivery (FOR UPDATE SKIP LOCKED); stale `sending` locks are reclaimed. */
async function claim(ids: string[] | null, limit: number): Promise<EmailOutboxRow[]> {
  const params: unknown[] = [LOCK_MS, limit];
  let filter = `(status IN ('queued','retrying') AND next_attempt_at <= (now() AT TIME ZONE 'UTC'))
                OR (status = 'sending' AND locked_until < (now() AT TIME ZONE 'UTC'))`;
  if (ids) {
    params.push(ids);
    // A retrying row waits for its next_attempt_at; a queued row is sent at once.
    filter = `id = ANY($3::uuid[]) AND (status = 'queued'
              OR (status = 'retrying' AND next_attempt_at <= (now() AT TIME ZONE 'UTC'))
              OR (status = 'sending' AND locked_until < (now() AT TIME ZONE 'UTC')))`;
  }
  const { rows } = await pool.query(
    `UPDATE email_outbox SET status = 'sending',
            locked_until = (now() AT TIME ZONE 'UTC') + ($1::int * interval '1 millisecond'),
            updated_at = now() AT TIME ZONE 'UTC'
      WHERE id IN (SELECT id FROM email_outbox WHERE ${filter}
                    ORDER BY next_attempt_at LIMIT $2 FOR UPDATE SKIP LOCKED)
      RETURNING id`,
    params
  );
  if (!rows.length) return [];
  return (
    (await db
      .select()
      .from(emailOutbox)
      .where(
        inArray(
          emailOutbox.id,
          rows.map((r: { id: string }) => r.id)
        )
      )
      // Oldest due first, as the claim picked them, so a tick works through rows in a stable order.
      .orderBy(emailOutbox.nextAttemptAt, emailOutbox.createdAt)) as EmailOutboxRow[]
  );
}

async function attempt(row: EmailOutboxRow, breaker?: TickBreaker): Promise<OutboxResult> {
  let refreshed =
    row.category === "notification"
      ? refreshQueuedNotificationEmail(row.subject, row.textBody)
      : null;
  if (
    !refreshed &&
    (row.idempotencyKey?.startsWith(`notif:${RETIRED_BANK_NOTIFICATION_PREFIX}`) ||
      (row.category === "notification" &&
        containsRetiredNotificationCopy(`${row.subject} ${row.textBody ?? ""} ${row.html ?? ""}`)))
  ) {
    return cancelPendingEmail(row.id);
  }
  // A sensitive message that lost its body (stored while no provider existed) can never be sent
  // by this row: the user asks again and gets a fresh link.
  if (row.sensitive && !row.html && !row.textBody) return cancelPendingEmail(row.id);
  const deliveryGuard =
    row.category === "portal_invite"
      ? isCurrentPortalInvite
      : row.relatedEntityType === OAUTH_MAILBOX_CHALLENGE_ENTITY
        ? isCurrentMailboxChallenge
        : null;
  if (deliveryGuard) {
    const [current] = await db
      .select({ id: emailOutbox.id })
      .from(emailOutbox)
      .where(and(eq(emailOutbox.id, row.id), deliveryGuard));
    if (!current) return cancelPendingEmail(row.id);
  }
  // B1: a delivery a person queued is re-authorised when it is sent, not when it was queued.
  if (row.category === "report_delivery") {
    const { isQueuedDeliveryAuthorized } = await import("../services/firm/delivery-authority");
    let authorized: boolean;
    try {
      authorized = await isQueuedDeliveryAuthorized(row);
    } catch (err) {
      // The access check itself failed: hold the message and try again later, never send.
      log.warn(
        { id: row.id, error: err instanceof Error ? err.name : "unknown" },
        "Report delivery access check failed; holding the message"
      );
      return deferClaimedRow(row, new Date(Date.now() + ACCESS_CHECK_RETRY_MS), "access-check");
    }
    if (!authorized) return cancelPendingEmail(row.id);
  }
  const transport = resolveTransport();
  if (!transport) {
    const [blocked] = await db
      .update(emailOutbox)
      .set({
        status: "blocked_no_provider",
        lockedUntil: null,
        lastError: "No email provider configured (RESEND_API_KEY or SMTP_HOST)",
        updatedAt: new Date(),
        // R5-9 / N-1: an unsent sensitive message keeps no live link at rest. The body is dropped;
        // a resend issues a fresh token and renders a new message.
        ...(dropsBodyWhenUnsent(row) ? { html: null, textBody: null } : {}),
      })
      .where(eq(emailOutbox.id, row.id))
      .returning();
    await recordEvent(row.id, "blocked");
    return toResult(blocked as EmailOutboxRow);
  }
  const attachments = await db
    .select()
    .from(emailOutboxAttachments)
    .where(eq(emailOutboxAttachments.outboxId, row.id));
  const attempts = row.attempts + 1;
  try {
    if (row.category === "notification") {
      // Historical and new notification keys end in the intended user id.
      const recipientId = notificationRecipientKey.exec(row.idempotencyKey ?? "")?.[1];
      if (
        !recipientId ||
        !row.companyId ||
        !(await canDeliverCompanyNotification(recipientId, row.toAddress, row.companyId))
      ) {
        return await cancelPendingEmail(row.id);
      }
    }
    if (row.category === "digest") {
      refreshed = await rebuildNotificationDigest(row);
      if (!refreshed) return await cancelPendingEmail(row.id);
    }
    const content = refreshed ?? row;
    const { providerMessageId } = await transport.send({
      outboxId: row.id,
      to: row.toAddress,
      cc: row.cc,
      replyTo: row.replyTo,
      fromName: row.fromName,
      subject: content.subject,
      html: content.html ?? "",
      text: content.textBody,
      attachments: attachments.map((a: typeof emailOutboxAttachments.$inferSelect) => ({
        filename: a.filename,
        contentType: a.contentType,
        content: Buffer.isBuffer(a.content) ? a.content : Buffer.from(a.content as Uint8Array),
      })),
    });
    // A delivery webhook (an SMTP DSN matches by outbox id) can land before this write: keep
    // the provider's outcome instead of downgrading it to "sent" (AU7 precedence).
    const stillSending = sql`${emailOutbox.status} = 'sending'`;
    const [sent] = await db
      .update(emailOutbox)
      .set({
        ...refreshed,
        status: sql`CASE WHEN ${stillSending} THEN 'sent' ELSE ${emailOutbox.status} END`,
        attempts,
        provider: transport.name,
        providerMessageId,
        sentAt: new Date(),
        lockedUntil: null,
        lastError: sql`CASE WHEN ${stillSending} THEN NULL ELSE ${emailOutbox.lastError} END`,
        updatedAt: new Date(),
        ...(row.sensitive ? { html: null, textBody: null } : {}),
      })
      .where(eq(emailOutbox.id, row.id))
      .returning();
    await recordEvent(row.id, "sent", null, transport.name, providerMessageId);
    await reconcileClientCommunication(row.id, (sent as EmailOutboxRow).status);
    log.info({ outboxId: row.id, provider: transport.name }, "Email delivered to provider");
    return toResult(sent as EmailOutboxRow);
  } catch (err) {
    const message = row.sensitive
      ? "Sensitive email delivery failed"
      : (err as Error)?.message || "Email provider error";
    const plan = planDeliveryFailure({
      err,
      previousAttempts: row.attempts,
      maxAttempts: row.maxAttempts,
      createdAt: row.createdAt,
      category: row.category,
    });
    const dead = plan.dead;
    // Only a mailbox-wide failure (auth, the sender's daily cap) stops the tick: a bare 452 or a
    // "rate limit" answer is about this message and must not hold up the healthy rows.
    if (plan.throttled && breaker && err instanceof EmailTransportError && err.mailboxWide) {
      breaker.tripped = { nextAttemptAt: plan.nextAttemptAt, provider: transport.name };
    }
    // Only a row this attempt still owns is marked for retry; one a provider webhook already
    // settled (delivered / bounced ...) keeps that outcome and is not resent.
    const [failed] = await db
      .update(emailOutbox)
      .set({
        ...refreshed,
        status: dead ? "dead" : "retrying",
        attempts: plan.attempts,
        provider: transport.name,
        lastError: message.slice(0, 2000),
        lockedUntil: null,
        nextAttemptAt: plan.nextAttemptAt,
        deadAt: dead ? new Date() : null,
        updatedAt: new Date(),
      })
      .where(and(eq(emailOutbox.id, row.id), eq(emailOutbox.status, "sending")))
      .returning();
    await recordEvent(row.id, dead ? "dead" : "failed", message, transport.name);
    if (dead && failed) await reconcileClientCommunication(row.id, "dead");
    const authFailure = err instanceof EmailTransportError && err.kind === "auth";
    const failureLog = { outboxId: row.id, attempts: plan.attempts, dead, err: message };
    if (authFailure) {
      // The mailbox credentials are wrong or revoked: every queued message fails until fixed.
      log.error(failureLog, "Email delivery failed: SMTP authentication rejected");
      if (shouldCaptureAuthFailure()) {
        captureException(new Error("SMTP authentication rejected"), {
          route: "email-outbox/smtp-auth",
          messageKind: row.category ?? "unknown",
        });
      }
    } else {
      log.warn(failureLog, "Email delivery failed");
    }
    // Counted once, when this attempt moved the row to dead. Only the kind is tagged: the error
    // may embed the recipient, so captureException is given a bare Error with no message.
    if (dead && failed) {
      captureException(new Error("Email outbox row dead"), {
        messageKind: row.category ?? "unknown",
      });
    }
    if (failed) return toResult(failed as EmailOutboxRow);
    const [settled] = await db.select().from(emailOutbox).where(eq(emailOutbox.id, row.id));
    return toResult(settled as EmailOutboxRow);
  }
}

async function cancelPendingEmail(id: string): Promise<OutboxResult> {
  const [cancelled] = await db
    .update(emailOutbox)
    .set({
      status: "cancelled",
      lockedUntil: null,
      updatedAt: new Date(),
      html: null,
      textBody: null,
      lastError: null,
    })
    .where(eq(emailOutbox.id, id))
    .returning();
  await recordEvent(id, "cancelled");
  return toResult(cancelled);
}

/**
 * R5-9: cancel the unsent invitation emails of one invitation (superseded by a resend, or the
 * invitation was cancelled) and drop their bodies, so no unsent message keeps a live link.
 */
export async function cancelUnsentPortalInvites(
  invitationId: string,
  exceptOutboxId?: string | null,
  executor: typeof db = db
): Promise<void> {
  await executor
    .update(emailOutbox)
    .set({
      status: "cancelled",
      lockedUntil: null,
      updatedAt: new Date(),
      html: null,
      textBody: null,
      lastError: null,
    })
    .where(
      and(
        eq(emailOutbox.category, "portal_invite"),
        eq(emailOutbox.relatedEntityType, "customer_portal_invitation"),
        eq(emailOutbox.relatedEntityId, invitationId),
        inArray(emailOutbox.status, ["queued", "retrying", "blocked_no_provider"]),
        exceptOutboxId ? sql`${emailOutbox.id} <> ${exceptOutboxId}` : undefined
      )
    );
}

/** Try to deliver one message now (no-op unless it is claimable). */
export async function deliverOutboxMessage(id: string): Promise<OutboxResult | null> {
  const [row] = await claim([id], 1);
  if (!row) {
    const [current] = await db.select().from(emailOutbox).where(eq(emailOutbox.id, id));
    return current ? toResult(current as EmailOutboxRow) : null;
  }
  return attempt(row);
}

/**
 * One worker tick: re-queue recently blocked rows when a provider is now configured, then
 * deliver due rows. Returns per-status counts.
 */
export async function processOutbox(limit = 50): Promise<Record<string, number>> {
  if (activeProviderName()) {
    await pool.query(
      `UPDATE email_outbox SET status = 'queued', next_attempt_at = now() AT TIME ZONE 'UTC', last_error = NULL,
              updated_at = now() AT TIME ZONE 'UTC'
        WHERE status = 'blocked_no_provider'
          AND category <> 'portal_invite'
          AND (NOT sensitive OR html IS NOT NULL)
          AND created_at > (now() AT TIME ZONE 'UTC') - CASE WHEN sensitive THEN interval '1 hour'
                                        ELSE interval '24 hours' END`
    );
  }
  const counts: Record<string, number> = {};
  const rows = await claim(null, limit);
  const breaker: TickBreaker = {};
  for (const row of rows) {
    // After a quota/auth failure the mailbox refuses the rest too, and more logins only invite
    // Gmail's "too many login attempts": defer them unsent, attempts untouched.
    const r = breaker.tripped
      ? await deferClaimedRow(row, breaker.tripped.nextAttemptAt, breaker.tripped.provider)
      : await attempt(row, breaker);
    counts[r.status] = (counts[r.status] ?? 0) + 1;
  }
  return counts;
}

/** Manually retry a dead / blocked / retrying row (staff action). */
export async function requeueOutboxMessage(
  id: string,
  companyId: string
): Promise<OutboxResult | null> {
  const [row] = await db
    .update(emailOutbox)
    .set({
      status: activeProviderName() ? "queued" : "blocked_no_provider",
      nextAttemptAt: new Date(),
      attempts: 0,
      deadAt: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(emailOutbox.id, id),
        eq(emailOutbox.companyId, companyId),
        inArray(emailOutbox.status, ["dead", "blocked_no_provider", "retrying"]),
        sql`(${emailOutbox.category} <> 'portal_invite' OR ${isCurrentPortalInvite})`,
        // A body-less (sensitive, never sent) row has nothing to retry: ask for a fresh message.
        sql`(NOT ${emailOutbox.sensitive} OR ${emailOutbox.html} IS NOT NULL)`
      )
    )
    .returning();
  if (!row) return null;
  return (await deliverOutboxMessage(row.id)) ?? toResult(row as EmailOutboxRow);
}

export async function getOutboxMessage(id: string): Promise<EmailOutboxRow | undefined> {
  const [row] = await db.select().from(emailOutbox).where(eq(emailOutbox.id, id));
  return row as EmailOutboxRow | undefined;
}

export async function listOutboxForCompany(
  companyId: string,
  opts: { relatedEntityId?: string; limit?: number } = {}
) {
  const conds = [eq(emailOutbox.companyId, companyId)];
  if (opts.relatedEntityId) conds.push(eq(emailOutbox.relatedEntityId, opts.relatedEntityId));
  const rows = await db
    .select({
      id: emailOutbox.id,
      toAddress: emailOutbox.toAddress,
      subject: emailOutbox.subject,
      idempotencyKey: emailOutbox.idempotencyKey,
      category: emailOutbox.category,
      relatedEntityType: emailOutbox.relatedEntityType,
      relatedEntityId: emailOutbox.relatedEntityId,
      status: emailOutbox.status,
      attempts: emailOutbox.attempts,
      lastError: emailOutbox.lastError,
      provider: emailOutbox.provider,
      sentAt: emailOutbox.sentAt,
      deliveredAt: emailOutbox.deliveredAt,
      bouncedAt: emailOutbox.bouncedAt,
      createdAt: emailOutbox.createdAt,
      attachmentCount: sql<number>`(SELECT count(*)::int FROM email_outbox_attachments a WHERE a.outbox_id = ${emailOutbox.id})`,
    })
    .from(emailOutbox)
    .where(and(...conds))
    .orderBy(desc(emailOutbox.createdAt))
    .limit(Math.min(opts.limit ?? 100, 500));
  return rows.map(({ idempotencyKey, ...row }) => ({
    ...row,
    subject:
      idempotencyKey?.startsWith(`notif:${RETIRED_BANK_NOTIFICATION_PREFIX}`) ||
      containsRetiredNotificationCopy(row.subject)
        ? BANK_RECONCILIATION_COPY.en
        : row.subject,
    lastError:
      row.lastError && containsRetiredNotificationCopy(row.lastError)
        ? BANK_RECONCILIATION_COPY.en
        : row.lastError,
  }));
}

export type ProviderEventType = "delivered" | "bounced" | "complained" | "opened" | "failed";

/**
 * Delivery-status precedence (AU7). Provider webhooks arrive concurrently and out of order
 * (e.g. "delivered" and "bounced" for the same message, or a DSN that beats the send's own
 * "sent" write), so every transition is ONE guarded UPDATE: the WHERE clause names the statuses
 * the event may replace, and Postgres re-checks it against the committed row when two writers
 * collide. A later or stronger state is never downgraded by a weaker or late event:
 *
 *   pre-send (queued, retrying, sending, blocked_no_provider, cancelled)
 *     < sent < delivered < dead (provider "failed") < bounced < complained
 *
 *   delivered / opened -> delivered   only from sending | sent | retrying | delivered
 *   failed             -> dead        unless already delivered, bounced or complained
 *   bounced            -> bounced     unless already complained (a bounce after delivery counts)
 *   complained         -> complained  always (strongest signal)
 *
 * Status timestamps keep the provider's event time (or receipt time when it sends none) and the
 * EARLIEST one wins when the same state is reported twice. Every event, applied or not, is still
 * appended to email_delivery_events so the delivery history stays complete.
 */
const DELIVERY_TRANSITIONS: Record<
  ProviderEventType,
  { to: EmailOutboxStatus; from?: EmailOutboxStatus[]; notFrom?: EmailOutboxStatus[] }
> = {
  delivered: { to: "delivered", from: ["sending", "sent", "retrying", "delivered"] },
  opened: { to: "delivered", from: ["sending", "sent", "retrying", "delivered"] },
  failed: { to: "dead", notFrom: ["delivered", "bounced", "complained"] },
  bounced: { to: "bounced", notFrom: ["complained"] },
  complained: { to: "complained" },
};

function earliest(column: AnyColumn, at: Date) {
  // timestamp (without time zone) columns hold UTC wall time, as drizzle writes them.
  const iso = at.toISOString();
  return sql`LEAST(COALESCE(${column}, ${iso}::timestamp), ${iso}::timestamp)`;
}

/**
 * Apply a provider delivery event (from a verified webhook). Matches by provider message id
 * (or outbox id). Returns the matched row id, or null when nothing matched.
 */
export async function applyProviderEvent(evt: {
  provider: string;
  providerMessageId?: string | null;
  outboxId?: string | null;
  type: ProviderEventType;
  detail?: string | null;
  occurredAt?: Date | null;
}): Promise<string | null> {
  let row: Pick<EmailOutboxRow, "id" | "sensitive"> | undefined;
  const match = { id: emailOutbox.id, sensitive: emailOutbox.sensitive };
  if (evt.outboxId && /^[0-9a-f-]{36}$/i.test(evt.outboxId)) {
    [row] = await db.select(match).from(emailOutbox).where(eq(emailOutbox.id, evt.outboxId));
  }
  if (!row && evt.providerMessageId) {
    [row] = await db
      .select(match)
      .from(emailOutbox)
      .where(eq(emailOutbox.providerMessageId, evt.providerMessageId));
  }
  if (!row) {
    await recordEvent(null, evt.type, null, evt.provider, evt.providerMessageId);
    return null;
  }
  const transition = DELIVERY_TRANSITIONS[evt.type];
  if (!transition) {
    await recordEvent(row.id, evt.type, null, evt.provider, evt.providerMessageId);
    return row.id;
  }
  const detail = row.sensitive ? null : evt.detail;
  const now = new Date();
  const at = evt.occurredAt && evt.occurredAt.getTime() <= now.getTime() ? evt.occurredAt : now;
  const patch: Record<string, unknown> = { status: transition.to, updatedAt: now };
  if (transition.to === "delivered") patch.deliveredAt = earliest(emailOutbox.deliveredAt, at);
  if (transition.to === "bounced") {
    patch.bouncedAt = earliest(emailOutbox.bouncedAt, at);
    patch.lastError = detail ?? "Bounced";
  }
  if (transition.to === "complained") patch.complainedAt = earliest(emailOutbox.complainedAt, at);
  if (transition.to === "dead") {
    patch.deadAt = earliest(emailOutbox.deadAt, at);
    patch.lastError = detail ?? "Delivery failed";
  }
  const applied = await db
    .update(emailOutbox)
    .set(patch as Partial<typeof emailOutbox.$inferInsert>)
    .where(
      and(
        eq(emailOutbox.id, row.id),
        transition.from ? inArray(emailOutbox.status, transition.from) : undefined,
        transition.notFrom ? notInArray(emailOutbox.status, transition.notFrom) : undefined
      )
    )
    .returning({ id: emailOutbox.id });
  await recordEvent(row.id, evt.type, detail, evt.provider, evt.providerMessageId);
  if (applied.length > 0) await reconcileClientCommunication(row.id, transition.to);
  return row.id;
}
