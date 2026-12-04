import { vatFilingOutstandingFilter } from "../tax/vat-filing-filter";
import type { Request, Response } from "express";
import { Router } from "express";
import type { Express } from "express";
import { z } from "zod";

import { db } from "../db";
import { eq, and, desc, inArray, gte, lte, like, sql } from "drizzle-orm";
import {
  clientCommunications,
  communicationTemplates,
  companies,
  emailOutbox,
  invoices,
  vatReturns,
} from "../../shared/schema";
import { authMiddleware } from "../middleware/auth";
import { denyClientAccess } from "./firm/shared";
import { requireFirmRole, getAccessibleCompanyIds } from "../middleware/rbac";
import { asyncHandler } from "../middleware/errorHandler";
import { createLogger } from "../config/logger";
import { deliverOutboxMessage } from "../outbox";
import { sendEmail, renderTemplate, type SendEmailResult } from "../services/email.service";
import { createAndEmitNotification } from "../services/socket.service";
import { notificationCopy, vatReminderEmailCopy } from "../../shared/server-copy";
import { recordAudit } from "../services/audit.service";
import { calendarDateKey } from "../../shared/uae-date";
import { zUuid } from "../../shared/validators/primitives";
import { firmSendEmailBody } from "../../shared/validators/firm-comms";
import { strictBody } from "../http/strict-body";
import { createHash } from "node:crypto";
import { requireFirmCompanyMfa } from "../services/security/policy";

/** "30 September 2026": the calendar day of a business date in any server TZ (N1). */
function longCalendarDate(value: Date | string, locale = "en-AE"): string {
  const key = calendarDateKey(value);
  if (!key) return "";
  return new Date(`${key}T00:00:00Z`).toLocaleDateString(locale, {
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });
}

const logger = createLogger("firm-comms-routes");

/** Thrown inside the send transaction when the outbox row could not be stored. */
class EnqueueFailedError extends Error {
  constructor(readonly result: SendEmailResult) {
    super("enqueue_failed");
  }
}

/** Outbox statuses for mail that has not gone out yet. */
const UNSENT_OUTBOX_STATUSES = ["queued", "sending", "retrying", "blocked_no_provider"] as const;

// ─── Schemas ──────────────────────────────────────────────────────────────────

const sendWhatsAppSchema = z.object({
  companyId: z.string().guid(),
  recipientPhone: z.string().min(1),
  body: z.string().min(1),
  templateType: z
    .enum(["vat_reminder", "invoice", "document_request", "payment_confirmation", "custom"])
    .optional(),
});

const templateSchema = z.object({
  id: z.string().guid().optional(),
  name: z.string().min(1),
  channel: z.enum(["whatsapp", "email", "sms"]),
  templateType: z.enum([
    "vat_reminder",
    "invoice",
    "document_request",
    "payment_confirmation",
    "custom",
  ]),
  subjectTemplate: z.string().optional(),
  bodyTemplate: z.string().min(1),
  language: z.enum(["en", "ar"]).default("en"),
  isActive: z.boolean().default(true),
});

const bulkRemindSchema = z.object({
  daysAhead: z.number().int().min(1).max(30).default(7),
  dryRun: z.boolean().default(false),
});

// ─── Route registration ───────────────────────────────────────────────────────

/** Escape LIKE wildcards so an id is matched literally. */
function escapeLike(v: string): string {
  return v.replace(/[%_\\]/g, (c) => "\\" + c);
}

export function registerFirmCommsRoutes(app: Express): void {
  const router = Router();

  // Scope auth + firm-role guards to /firm/* so this router (mounted at /api)
  // does not short-circuit unrelated /api requests like /api/health.
  // NR-only client comms (WhatsApp + email to NR clients). Scoped to
  // /firm/comms so this NR guard never shadows the multi-firm /firm/* routers
  // registered after it.
  router.use("/firm/comms", authMiddleware);
  router.use("/firm/comms", requireFirmRole());

  // ─── GET /api/firm/comms/log ──────────────────────────────────────────────
  router.get(
    "/firm/comms/log",
    asyncHandler(async (req: Request, res: Response) => {
      const { id: userId, firmRole } = req.user!;
      const companyId = zUuid.optional().parse(req.query.companyId);
      const { channel, from, to, page = "1", limit = "50" } = req.query as Record<string, string>;

      const accessibleIds = await getAccessibleCompanyIds(
        userId,
        firmRole ?? "",
        req.user?.isAdmin === true
      );

      if (accessibleIds !== null && accessibleIds.length === 0) {
        return res.json({ data: [], total: 0, page: 1, limit: 50 });
      }

      const pageNum = Math.max(1, parseInt(page, 10) || 1);
      const limitNum = Math.min(100, parseInt(limit, 10) || 50);
      const offset = (pageNum - 1) * limitNum;
      if (companyId && accessibleIds !== null && !accessibleIds.includes(companyId)) {
        return res.json({ data: [], total: 0, page: pageNum, limit: limitNum });
      }
      const companyIds = companyId ? [companyId] : accessibleIds;
      if (!(await requireFirmCompanyMfa(req.user!, res, companyIds ?? []))) return;

      const whereClause = and(
        companyIds === null ? undefined : inArray(clientCommunications.companyId, companyIds),
        channel ? eq(clientCommunications.channel, channel) : undefined,
        from ? gte(clientCommunications.sentAt, new Date(from)) : undefined,
        to ? lte(clientCommunications.sentAt, new Date(to)) : undefined
      );

      const [rows, countResult] = await Promise.all([
        db
          .select({
            id: clientCommunications.id,
            companyId: clientCommunications.companyId,
            companyName: companies.name,
            userId: clientCommunications.userId,
            channel: clientCommunications.channel,
            direction: clientCommunications.direction,
            recipientPhone: clientCommunications.recipientPhone,
            recipientEmail: clientCommunications.recipientEmail,
            subject: clientCommunications.subject,
            body: clientCommunications.body,
            status: clientCommunications.status,
            templateType: clientCommunications.templateType,
            sentAt: clientCommunications.sentAt,
            createdAt: clientCommunications.createdAt,
          })
          .from(clientCommunications)
          .innerJoin(companies, eq(companies.id, clientCommunications.companyId))
          .where(whereClause)
          .orderBy(desc(clientCommunications.sentAt))
          .limit(limitNum)
          .offset(offset),
        db
          .select({ cnt: sql<number>`count(*)::int` })
          .from(clientCommunications)
          .where(whereClause)
          .then((r: { cnt: number }[]) => r[0]?.cnt ?? 0),
      ]);

      res.json({ data: rows, total: countResult, page: pageNum, limit: limitNum });
    })
  );

  // ─── GET /api/firm/comms/log/:companyId ───────────────────────────────────
  router.get(
    "/firm/comms/log/:companyId",
    asyncHandler(async (req: Request, res: Response) => {
      const companyId = zUuid.safeParse(req.params.companyId).data;
      if (!companyId) return denyClientAccess(res, req.params.companyId);
      const { id: userId, firmRole } = req.user!;

      const accessibleIds = await getAccessibleCompanyIds(
        userId,
        firmRole ?? "",
        req.user?.isAdmin === true
      );
      if (accessibleIds !== null && !accessibleIds.includes(companyId)) {
        return denyClientAccess(res, companyId);
      }
      if (!(await requireFirmCompanyMfa(req.user!, res, [companyId]))) return;

      const rows = await db
        .select()
        .from(clientCommunications)
        .where(eq(clientCommunications.companyId, companyId))
        .orderBy(desc(clientCommunications.sentAt))
        .limit(100);

      res.json(rows);
    })
  );

  // ─── POST /api/firm/comms/send-email ──────────────────────────────────────
  router.post(
    "/firm/comms/send-email",
    strictBody(firmSendEmailBody, { allowServerOwned: ["companyId"] }),
    asyncHandler(async (req: Request, res: Response) => {
      const { id: userId, firmRole } = req.user!;
      const validated = firmSendEmailBody.parse(req.body);

      const accessibleIds = await getAccessibleCompanyIds(
        userId,
        firmRole ?? "",
        req.user?.isAdmin === true
      );
      if (accessibleIds !== null && !accessibleIds.includes(validated.companyId)) {
        return denyClientAccess(res, validated.companyId);
      }

      const [company] = await db
        .select()
        .from(companies)
        .where(eq(companies.id, validated.companyId))
        .limit(1);

      if (!company) {
        return res.status(404).json({ message: "Company not found" });
      }

      // Resolve subject/body — either from request or from a saved template
      let subject = validated.subject ?? "";
      let body = validated.body ?? "";

      if (validated.templateId) {
        const [tmpl] = await db
          .select()
          .from(communicationTemplates)
          .where(eq(communicationTemplates.id, validated.templateId))
          .limit(1);

        if (!tmpl || tmpl.channel !== "email" || !tmpl.isActive) {
          return res.status(404).json({ message: "Template not found" });
        }

        // Build template variable substitutions
        const vars: Record<string, string> = {
          companyName: company.name,
          contactEmail: company.contactEmail ?? "",
          trnVatNumber: company.trnVatNumber ?? "",
        };

        // Enrich with invoice data when invoiceId is provided
        if (validated.invoiceId) {
          const [inv] = await db
            .select()
            .from(invoices)
            .where(
              and(eq(invoices.id, validated.invoiceId), eq(invoices.companyId, validated.companyId))
            )
            .limit(1);

          if (inv) {
            vars.invoiceNumber = inv.number;
            vars.customerName = inv.customerName;
            vars.invoiceDate = longCalendarDate(inv.date);
            vars.dueDate = inv.dueDate ? longCalendarDate(inv.dueDate) : "";
            vars.total = `${inv.currency} ${inv.total.toFixed(2)}`;
            vars.subtotal = `${inv.currency} ${inv.subtotal.toFixed(2)}`;
            vars.vatAmount = `${inv.currency} ${inv.vatAmount.toFixed(2)}`;
            vars.currency = inv.currency;
            vars.invoiceStatus = inv.status;
          }
        }

        subject = subject || renderTemplate(tmpl.subjectTemplate ?? tmpl.name, vars);
        body = body || renderTemplate(tmpl.bodyTemplate, vars);
      }

      if (!subject || !body) {
        return res.status(400).json({ message: "Could not resolve subject or body from template" });
      }

      // Dedupe: (1) mail for the same company, recipient, subject and body that the outbox still
      // holds unsent is returned as the duplicate, whatever the minute; (2) the minute bucket in
      // the key only guards a double-click on mail that already went out. Neither stops a
      // deliberate later resend of mail that was delivered or has dead-lettered.
      const recipient = validated.recipientEmail.trim().toLowerCase();
      const contentHash = createHash("sha256")
        .update(JSON.stringify([validated.companyId, recipient, subject, body]))
        .digest("hex");
      const keyPrefix = `firm-email:${contentHash}:`;
      const idempotencyKey = `${keyPrefix}${Math.floor(Date.now() / 60_000)}`;
      // A transaction-scoped advisory lock on (company, content hash) serialises concurrent
      // sends of the same content: the minute bucket in the idempotency key can differ across a
      // minute boundary, so the lookup and the outbox insert must not interleave. The lock is
      // released at COMMIT, after the outbox row and the log row are visible.
      const logMetadata = (r: SendEmailResult) =>
        JSON.stringify({
          templateId: validated.templateId,
          invoiceId: validated.invoiceId,
          provider: r.provider,
          outboxId: r.id,
        });
      type SendOutcome = {
        comm: typeof clientCommunications.$inferSelect | null;
        result: SendEmailResult;
        heldByOutbox: boolean;
        logStatus: string;
      };
      let outcome: SendOutcome;
      try {
        outcome = await db.transaction(async (tx) => {
          await tx.execute(
            sql`SELECT pg_advisory_xact_lock(hashtextextended(${`firm-email:${validated.companyId}:${contentHash}`}, 0))`
          );
          const [unsent] = await tx
            .select({
              id: emailOutbox.id,
              status: emailOutbox.status,
              provider: emailOutbox.provider,
            })
            .from(emailOutbox)
            .where(
              and(
                eq(emailOutbox.companyId, validated.companyId),
                like(emailOutbox.idempotencyKey, `${keyPrefix}%`),
                inArray(emailOutbox.status, [...UNSENT_OUTBOX_STATUSES])
              )
            )
            .limit(1);
          const result: SendEmailResult = unsent
            ? {
                sent: false,
                queued: true,
                id: unsent.id,
                status: unsent.status as SendEmailResult["status"],
                provider: unsent.provider ?? undefined,
                duplicate: true,
              }
            : await sendEmail(validated.recipientEmail, subject, body, {
                fromName: company.name,
                companyId: validated.companyId,
                category: "firm_communication",
                idempotencyKey,
                // Enqueue under the lock; the delivery attempt runs after COMMIT (below).
                deliverNow: false,
                executor: tx as unknown as typeof db,
              });
          // sendEmail swallows an enqueue error, but a SQL error inside this transaction has
          // already aborted it: roll back (releasing the lock) and log the failure outside it.
          if (!unsent && result.status === "not_queued") throw new EnqueueFailedError(result);
          // Mail the outbox still holds (no provider yet, or retrying) is queued, not failed.
          const heldByOutbox =
            !result.sent &&
            result.queued &&
            (UNSENT_OUTBOX_STATUSES as readonly string[]).includes(result.status);
          const logStatus = result.sent ? "sent" : heldByOutbox ? "queued" : "failed";

          if (result.duplicate) {
            // Make sure the duplicate has a log row (the first request may have died before its insert).
            const [existingComm] = await tx
              .select({ id: clientCommunications.id })
              .from(clientCommunications)
              .where(
                and(
                  eq(clientCommunications.companyId, validated.companyId),
                  eq(clientCommunications.channel, "email"),
                  sql`${clientCommunications.metadata} LIKE ${`%"outboxId":"${escapeLike(result.id ?? "")}"%`}`
                )
              )
              .limit(1);
            if (!existingComm && result.id) {
              await tx.insert(clientCommunications).values({
                companyId: validated.companyId,
                userId,
                channel: "email",
                direction: "outbound",
                recipientEmail: validated.recipientEmail,
                subject,
                body,
                status: logStatus,
                templateType: validated.templateType ?? "custom",
                metadata: JSON.stringify({ outboxId: result.id, provider: result.provider }),
              });
            }
            return { comm: null, result, heldByOutbox, logStatus };
          }

          const [comm] = await tx
            .insert(clientCommunications)
            .values({
              companyId: validated.companyId,
              userId,
              channel: "email",
              direction: "outbound",
              recipientEmail: validated.recipientEmail,
              subject,
              body,
              status: logStatus,
              templateType: validated.templateType ?? "custom",
              metadata: JSON.stringify({
                templateId: validated.templateId,
                invoiceId: validated.invoiceId,
                provider: result.provider,
                outboxId: result.id,
              }),
            })
            .returning();
          return { comm, result, heldByOutbox, logStatus };
        });
      } catch (err) {
        if (!(err instanceof EnqueueFailedError)) throw err;
        const [failedComm] = await db
          .insert(clientCommunications)
          .values({
            companyId: validated.companyId,
            userId,
            channel: "email",
            direction: "outbound",
            recipientEmail: validated.recipientEmail,
            subject,
            body,
            status: "failed",
            templateType: validated.templateType ?? "custom",
            metadata: logMetadata(err.result),
          })
          .returning();
        outcome = {
          comm: failedComm,
          result: err.result,
          heldByOutbox: false,
          logStatus: "failed",
        };
      }
      let { result, heldByOutbox, logStatus } = outcome;
      let comm = outcome.comm;
      // First delivery attempt, after the lock is released. The outbox settles the log row
      // (queued -> sent / failed) and stamps sent_at; re-read it for the response.
      if (comm && result.id && !result.duplicate && result.status === "queued") {
        const delivered = await deliverOutboxMessage(result.id);
        if (delivered) {
          result = {
            ...result,
            sent: delivered.status === "sent" || delivered.status === "delivered",
            status: delivered.status,
            ...(delivered.provider ? { provider: delivered.provider } : {}),
            ...(delivered.error ? { error: delivered.error } : {}),
          };
          heldByOutbox =
            !result.sent && (UNSENT_OUTBOX_STATUSES as readonly string[]).includes(result.status);
          logStatus = result.sent ? "sent" : heldByOutbox ? "queued" : "failed";
          const [fresh] = await db
            .select()
            .from(clientCommunications)
            .where(
              and(
                eq(clientCommunications.id, comm.id),
                eq(clientCommunications.companyId, validated.companyId)
              )
            );
          if (fresh) comm = fresh;
        }
      }
      if (!comm) {
        return res.json({
          success: result.sent,
          duplicate: true,
          deliveryStatus: logStatus,
          provider: result.provider,
          note: "This email was already submitted; no second copy was created.",
        });
      }
      // Only mail that actually went out is announced; held or failed mail is not.
      if (result.sent) {
        createAndEmitNotification({
          userId,
          companyId: validated.companyId,
          type: "communication",
          ...notificationCopy(
            "notification.emailSentToClient.title",
            "notification.emailSentToClient.message",
            { subject, recipient: validated.recipientEmail }
          ),
          priority: "normal",
          relatedEntityType: "communication",
          relatedEntityId: comm.id,
          actionUrl: "/firm/comms",
        }).catch(() => {});
      }

      await recordAudit({
        userId,
        companyId: validated.companyId,
        action: "firm_communication_email",
        entityType: "client_communication",
        entityId: comm.id,
        req,
        extra: {
          channel: "email",
          deliveryStatus: comm.status,
          templateType: comm.templateType,
          recipientEmail: validated.recipientEmail,
        },
      });

      res.json({
        success: result.sent,
        deliveryStatus: comm.status,
        provider: result.provider,
        communication: comm,
        ...(heldByOutbox
          ? { note: "The email outbox is holding this message and will deliver it later." }
          : result.error
            ? { note: result.error }
            : {}),
      });
    })
  );

  // ─── POST /api/firm/comms/send-whatsapp ───────────────────────────────────
  router.post(
    "/firm/comms/send-whatsapp",
    asyncHandler(async (req: Request, res: Response) => {
      const { id: userId, firmRole } = req.user!;
      const validated = sendWhatsAppSchema.parse(req.body);

      const accessibleIds = await getAccessibleCompanyIds(
        userId,
        firmRole ?? "",
        req.user?.isAdmin === true
      );
      if (accessibleIds !== null && !accessibleIds.includes(validated.companyId)) {
        return denyClientAccess(res, validated.companyId);
      }

      const [company] = await db
        .select({ id: companies.id })
        .from(companies)
        .where(eq(companies.id, validated.companyId))
        .limit(1);
      if (!company) {
        return res.status(404).json({ message: "Company not found" });
      }

      const [comm] = await db
        .insert(clientCommunications)
        .values({
          companyId: validated.companyId,
          userId,
          channel: "whatsapp",
          direction: "outbound",
          recipientPhone: validated.recipientPhone,
          body: validated.body,
          status: "logged",
          templateType: validated.templateType ?? "custom",
          sentAt: new Date(),
          metadata: JSON.stringify({
            deliveryMode: "logged_only",
            reason: "WhatsApp Business API integration pending",
          }),
        })
        .returning();

      createAndEmitNotification({
        userId,
        companyId: validated.companyId,
        type: "communication",
        ...notificationCopy(
          "notification.whatsappLogged.title",
          "notification.whatsappLogged.message",
          { phone: validated.recipientPhone }
        ),
        priority: "normal",
        relatedEntityType: "communication",
        relatedEntityId: comm.id,
        actionUrl: "/firm/comms",
      }).catch(() => {});

      await recordAudit({
        userId,
        companyId: validated.companyId,
        action: "firm_communication_whatsapp_logged",
        entityType: "client_communication",
        entityId: comm.id,
        req,
        extra: {
          channel: "whatsapp",
          deliveryStatus: "logged",
          templateType: comm.templateType,
          recipientPhone: validated.recipientPhone,
        },
      });

      res.json({
        success: true,
        deliveryStatus: "logged",
        communication: comm,
        note: "WhatsApp Business API integration pending — message was logged only and not delivered.",
      });
    })
  );

  // ─── GET /api/firm/comms/templates ────────────────────────────────────────
  router.get(
    "/firm/comms/templates",
    asyncHandler(async (_req: Request, res: Response) => {
      const templates = await db
        .select()
        .from(communicationTemplates)
        .orderBy(communicationTemplates.name);

      res.json(templates);
    })
  );

  // ─── POST /api/firm/comms/templates ───────────────────────────────────────
  router.post(
    "/firm/comms/templates",
    asyncHandler(async (req: Request, res: Response) => {
      const { id: userId } = req.user!;
      const validated = templateSchema.parse(req.body);

      if (validated.id) {
        const [updated] = await db
          .update(communicationTemplates)
          .set({
            name: validated.name,
            channel: validated.channel,
            templateType: validated.templateType,
            subjectTemplate: validated.subjectTemplate,
            bodyTemplate: validated.bodyTemplate,
            language: validated.language,
            isActive: validated.isActive,
          })
          .where(eq(communicationTemplates.id, validated.id))
          .returning();
        if (!updated) return res.status(404).json({ message: "Template not found" });
        await recordAudit({
          userId,
          action: "firm_communication_template_update",
          entityType: "communication_template",
          entityId: updated.id,
          req,
          extra: {
            channel: updated.channel,
            templateType: updated.templateType,
            language: updated.language,
            isActive: updated.isActive,
          },
        });
        res.json(updated);
      } else {
        const [created] = await db
          .insert(communicationTemplates)
          .values({
            name: validated.name,
            channel: validated.channel,
            templateType: validated.templateType,
            subjectTemplate: validated.subjectTemplate,
            bodyTemplate: validated.bodyTemplate,
            language: validated.language,
            isActive: validated.isActive,
          })
          .returning();
        await recordAudit({
          userId,
          action: "firm_communication_template_create",
          entityType: "communication_template",
          entityId: created.id,
          req,
          extra: {
            channel: created.channel,
            templateType: created.templateType,
            language: created.language,
            isActive: created.isActive,
          },
        });
        res.status(201).json(created);
      }
    })
  );

  // ─── POST /api/firm/comms/bulk-remind ─────────────────────────────────────
  router.post(
    "/firm/comms/bulk-remind",
    asyncHandler(async (req: Request, res: Response) => {
      const { id: userId, firmRole } = req.user!;
      const { daysAhead, dryRun } = bulkRemindSchema.parse(req.body);

      const accessibleIds = await getAccessibleCompanyIds(
        userId,
        firmRole ?? "",
        req.user?.isAdmin === true
      );
      if (accessibleIds !== null && accessibleIds.length === 0) {
        return res.json({ sent: 0, failed: 0, results: [], preview: [] });
      }

      const now = new Date();
      const cutoff = new Date(now.getTime() + daysAhead * 24 * 60 * 60 * 1000);

      const dueSoon = await db
        .select({
          companyId: vatReturns.companyId,
          companyName: companies.name,
          contactEmail: companies.contactEmail,
          locale: companies.locale,
          dueDate: vatReturns.dueDate,
          periodEnd: vatReturns.periodEnd,
          vatStatus: vatReturns.status,
        })
        .from(vatReturns)
        .innerJoin(companies, eq(companies.id, vatReturns.companyId))
        .where(
          and(
            eq(companies.companyType, "client"),
            vatFilingOutstandingFilter,
            gte(vatReturns.dueDate, now),
            lte(vatReturns.dueDate, cutoff),
            accessibleIds !== null ? inArray(vatReturns.companyId, accessibleIds) : undefined
          )
        )
        .orderBy(vatReturns.dueDate);

      // Deduplicate — keep earliest due date per company
      const seen = new Set<string>();
      const targets = dueSoon.filter((r: (typeof dueSoon)[number]) => {
        if (seen.has(r.companyId)) return false;
        seen.add(r.companyId);
        return true;
      });

      if (dryRun) {
        return res.json({ preview: targets, count: targets.length, dryRun: true });
      }

      const results: {
        companyId: string;
        companyName: string;
        sent: boolean;
        skipped?: "skipped_recent";
        note?: string;
      }[] = [];

      // Dedupe: a company that already got a vat_reminder for this due date in the last 24h
      // is skipped, so re-running the bulk send does not email every client again.
      const recentSince = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      const recentRows = targets.length
        ? await db
            .select({
              companyId: clientCommunications.companyId,
              metadata: clientCommunications.metadata,
            })
            .from(clientCommunications)
            .where(
              and(
                inArray(
                  clientCommunications.companyId,
                  targets.map((t: (typeof targets)[number]) => t.companyId)
                ),
                eq(clientCommunications.channel, "email"),
                eq(clientCommunications.templateType, "vat_reminder"),
                // Only reminders that went out (or that the outbox still holds) block a resend.
                inArray(clientCommunications.status, ["sent", "queued"]),
                gte(clientCommunications.createdAt, recentSince)
              )
            )
        : [];
      const recentKeys = new Set<string>();
      for (const row of recentRows as { companyId: string; metadata: string | null }[]) {
        try {
          const due = (JSON.parse(row.metadata ?? "{}") as { dueDate?: string }).dueDate;
          if (due) recentKeys.add(`${row.companyId}|${new Date(due).getTime()}`);
        } catch {
          // unreadable metadata cannot match a due date
        }
      }

      for (const target of targets) {
        if (recentKeys.has(`${target.companyId}|${new Date(target.dueDate).getTime()}`)) {
          results.push({
            companyId: target.companyId,
            companyName: target.companyName,
            sent: false,
            skipped: "skipped_recent",
            note: "skipped_recent",
          });
          continue;
        }
        if (!target.contactEmail) {
          results.push({
            companyId: target.companyId,
            companyName: target.companyName,
            sent: false,
            note: "No contact email on file",
          });
          continue;
        }

        const { subject, body } = vatReminderEmailCopy(target.locale, {
          companyName: target.companyName,
          dueDate: longCalendarDate(target.dueDate, target.locale === "ar" ? "ar-AE" : "en-AE"),
        });

        const result = await sendEmail(target.contactEmail, subject, body, {
          fromName: "NR Accounting",
          // The company id lets the outbox settle the log row below (T-385 reconcile).
          companyId: target.companyId,
          category: "firm_communication",
        });
        const sent = result.sent;
        // Mail the outbox still holds (no provider yet, or retrying) is queued, not failed.
        const heldByOutbox =
          !sent &&
          result.queued &&
          ["queued", "sending", "retrying", "blocked_no_provider"].includes(result.status);
        const note = result.error;

        await db.insert(clientCommunications).values({
          companyId: target.companyId,
          userId,
          channel: "email",
          direction: "outbound",
          recipientEmail: target.contactEmail,
          subject,
          body,
          status: sent ? "sent" : heldByOutbox ? "queued" : "failed",
          templateType: "vat_reminder",
          sentAt: new Date(),
          metadata: JSON.stringify({
            dueDate: target.dueDate,
            periodEnd: target.periodEnd,
            bulkSend: true,
            ...(result.id ? { outboxId: result.id } : {}),
          }),
        });

        results.push({
          companyId: target.companyId,
          companyName: target.companyName,
          sent,
          ...(note ? { note } : {}),
        });
      }

      await recordAudit({
        userId,
        action: "firm_bulk_vat_reminder",
        entityType: "client_communication",
        req,
        extra: {
          daysAhead,
          sent: results.filter((r) => r.sent).length,
          failed: results.filter((r) => !r.sent && !r.skipped).length,
          skippedRecent: results.filter((r) => r.skipped).length,
          companyIds: results.map((r) => r.companyId),
        },
      });

      res.json({
        sent: results.filter((r) => r.sent).length,
        failed: results.filter((r) => !r.sent && !r.skipped).length,
        skipped_recent: results.filter((r) => r.skipped).length,
        results,
      });
    })
  );

  app.use("/api", router);
  logger.info("Firm comms routes registered at /api/firm/comms/*");
}
