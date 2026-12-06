/**
 * Payment Chasing Autopilot — HTTP routes (Phase 4).
 *
 * The pure logic lives in `payment-chasing.service.ts`. These routes are the
 * thin glue that:
 *   - loads invoices / payments / contacts from storage
 *   - asks the service to compute aging + recommended levels
 *   - writes paymentChases rows + updates invoice.chaseLevel when sending
 *   - returns rendered reminder text for customer email/manual workflows
 *
 * Every endpoint names its company (or an invoice that resolves to one). A company the caller
 * cannot reach answers 404 "Company not found" (`assertCompanyReachable`), the same body as a
 * missing company, and a missing template or invoice answers the generic 404 "Not found", so a
 * bypass actor cannot tell another tenant's row from a missing one. The customer /firm
 * middleware split mirrors invoices.routes.ts.
 */

import { getInvoiceBalances } from "../services/invoice-balances";
import type { InvoiceBalanceFields } from "../../shared/invoice-balance";
import type { Express, Request, Response } from "express";
import { z } from "zod";
import { storage } from "../storage";
import { assertCompanyReachable } from "../middleware/company-reachable";
import { authMiddleware, requireCustomer } from "../middleware/auth";
import { asyncHandler } from "../middleware/errorHandler";
import { parseStrict, strictBody } from "../http/strict-body";
import { hasEmailProvider, sendEmail } from "../services/email.service";
import { DomainError } from "../errors";
import { resolve } from "../platform/service-registry";
import type { FxConvert } from "../services/fx";
import { doNotChaseBodySchema } from "../../shared/validators/chasing";
import { createLogger } from "../config/logger";
import { recordAudit } from "../services/audit.service";
import {
  type ChaseAgingRow,
  type ChasePayment,
  type ChaseLanguage,
  buildAgingRow,
  isOverdueAndChaseable,
  nextLevelFor,
  isFrequencyEligible,
  contextForInvoice,
  renderTemplate,
  groupByClient,
  totalsByCurrency,
  totalInBase,
  computeEffectiveness,
} from "../services/payment-chasing.service";

const log = createLogger("chasing");

// ─── Helpers ────────────────────────────────────────────────────────────────

// Walk the user's companies to find the invoice. Storage queries are
// tenant-scoped, so a hit also proves the user has access — the multi-tenant
// version of getInvoice requires companyId so we cannot fetch by id alone.
async function findInvoiceForUser(userId: string, invoiceId: string, firmRole?: string | null) {
  const userCompanies = await storage.getAccessibleCompanies(userId, firmRole);
  for (const c of userCompanies) {
    const invoice = await storage.getInvoice(invoiceId, c.id);
    if (invoice) return invoice;
  }
  return undefined;
}

/** Settled amount per invoice, from the settlement rule, in the shape the chasing maths takes. */
function settledAsPayments(
  invoices: Array<{ id: string; total: unknown }>,
  balances: Map<string, InvoiceBalanceFields>
): ChasePayment[] {
  return invoices.map((inv) => {
    const total = Number(inv.total) || 0;
    const open = balances.get(inv.id)?.openBalance ?? total;
    return { invoiceId: inv.id, amount: Math.max(0, total - open) };
  });
}

async function loadAgingRows(companyId: string): Promise<ChaseAgingRow[]> {
  // Fetch invoices and all their payments in two queries, not 1+N. Each
  // invoice row only needs its own payments, but a single SELECT scoped to
  // companyId is far cheaper than fanning out per-invoice on a large book.
  // PR-61 port: the amount settled comes from the one settlement rule
  // (server/reporting/settlement.ts: payments + credit notes + applied credits), so a
  // partly credited invoice is chased for what is really open, not its full total.
  const [invoices, balances] = await Promise.all([
    storage.getInvoicesByCompanyId(companyId),
    getInvoiceBalances(companyId),
  ]);
  const flatPayments = settledAsPayments(invoices, balances);
  return invoices.map((inv) =>
    buildAgingRow(
      {
        id: inv.id,
        number: inv.number,
        customerName: inv.customerName,
        currency: inv.currency,
        total: Number(inv.total) || 0,
        dueDate: inv.dueDate,
        status: inv.status,
        contactId: inv.contactId,
        chaseLevel: inv.chaseLevel ?? 0,
        lastChasedAt: inv.lastChasedAt,
        doNotChase: inv.doNotChase ?? false,
        invoiceType: inv.invoiceType,
      },
      flatPayments
    )
  );
}

// Minimum seconds between successive chases for the same invoice — protects
// against double-clicks and concurrent bulk runs at the database layer. The
// human-readable frequency (chaseFrequencyDays) is enforced separately.
const CHASE_RACE_LOCKOUT_SECONDS = 30;

/** Chase-history status for an email_outbox status (the row is the source of truth). */
function chaseStatusFromOutbox(outbox: string): string {
  // "sent" stays the manual copy-paste status ("Prepared"); an email the provider took is "emailed".
  if (outbox === "sent" || outbox === "delivered") return "emailed";
  if (outbox === "blocked_no_provider") return "blocked_no_provider";
  if (
    outbox === "dead" ||
    outbox === "bounced" ||
    outbox === "complained" ||
    outbox === "cancelled"
  )
    return "failed";
  return "queued"; // queued, sending, retrying
}

function parseDoNotChaseList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

async function loadChaseableRows(companyId: string, configuredOptOuts?: string | null) {
  const [rows, contactOptOuts] = await Promise.all([
    loadAgingRows(companyId),
    storage.getDoNotChaseContactIds(companyId),
  ]);
  const optedOut = new Set([...contactOptOuts, ...parseDoNotChaseList(configuredOptOuts)]);
  return rows.filter(
    (row) =>
      isOverdueAndChaseable(row) && (!row.invoice.contactId || !optedOut.has(row.invoice.contactId))
  );
}

// ─── Schemas ────────────────────────────────────────────────────────────────

// The single send never emails: it returns the rendered text for the user to copy and paste, so
// the chase is always recorded as a manual one (an accepted `method` is ignored).
const sendChaseSchema = z.object({
  level: z.number().int().min(1).max(4).optional(),
  language: z.enum(["en", "ar"]).optional(),
  method: z.enum(["email", "manual"]).optional(),
  paymentLink: z.string().url().optional().or(z.literal("")),
  senderName: z.string().min(1).max(200).optional(),
});

// Cap bulk-send batch size. The general API rate limiter (100 req/min) doesn't
// help here because one request can fan out into many DB writes; bound the
// blast radius per request and cap total candidates we'll process even when
// `invoiceIds` is omitted (i.e. "chase everything overdue").
const BULK_SEND_MAX = 200;

// Bulk send always goes through the durable email outbox; there is no other method.
const bulkSendSchema = z.object({
  language: z.enum(["en", "ar"]).optional(),
  paymentLink: z.string().url().optional().or(z.literal("")),
  senderName: z.string().min(1).max(200).optional(),
  invoiceIds: z.array(z.string().guid()).max(BULK_SEND_MAX).optional(),
});

const updateConfigSchema = z.object({
  autoChaseEnabled: z.boolean().optional(),
  chaseFrequencyDays: z.number().int().min(1).max(365).optional(),
  maxLevel: z.number().int().min(1).max(4).optional(),
  preferredMethod: z.enum(["email"]).optional(),
  doNotChaseContactIds: z.array(z.string().guid()).optional(),
  defaultLanguage: z.enum(["en", "ar"]).optional(),
});

const upsertTemplateSchema = z.object({
  level: z.number().int().min(1).max(4),
  language: z.enum(["en", "ar"]),
  subject: z.string().max(500).nullable().optional(),
  body: z.string().min(1).max(5000),
});

// ─── Registration ───────────────────────────────────────────────────────────

export function registerChasingRoutes(app: Express) {
  // ── Aging ──────────────────────────────────────────────────────────────
  app.get(
    "/api/chasing/overdue/:companyId",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      await assertCompanyReachable(req.user!, companyId);
      const rows = await loadAgingRows(companyId);
      const overdue = rows.filter(isOverdueAndChaseable);
      const baseCurrency = (await storage.getCompany(companyId))?.baseCurrency ?? "AED";
      const convertFn = resolve<FxConvert>("fx.convert");
      const base = await totalInBase(overdue, baseCurrency, (fils, from, to) =>
        convertFn(companyId, fils, from, to)
      );
      res.json({
        rows: overdue,
        buckets: {
          "1-7": overdue.filter((r) => r.bucket === "1-7").length,
          "8-30": overdue.filter((r) => r.bucket === "8-30").length,
          "31-60": overdue.filter((r) => r.bucket === "31-60").length,
          "60+": overdue.filter((r) => r.bucket === "60+").length,
        },
        // Amounts in different currencies are never added: one total per currency.
        totalsByCurrency: totalsByCurrency(overdue),
        baseCurrency,
        ...base,
      });
    })
  );

  // ── Queue (eligible for next chase action) ─────────────────────────────
  app.get(
    "/api/chasing/queue/:companyId",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      await assertCompanyReachable(req.user!, companyId);
      const config = await storage.getChaseConfig(companyId);
      const frequency = config?.chaseFrequencyDays ?? 7;
      const maxLevel = config?.maxLevel ?? 4;

      const rows = await loadChaseableRows(companyId, config?.doNotChaseContactIds);
      const queue = rows
        .filter((r) => isFrequencyEligible(r.invoice.lastChasedAt, frequency))
        .filter((r) => nextLevelFor(r, { maxLevel }) !== null)
        .map((r) => ({ ...r, nextLevel: nextLevelFor(r, { maxLevel }) }));

      res.json({
        queue,
        groups: groupByClient(queue),
        config: {
          frequencyDays: frequency,
          maxLevel,
          preferredMethod: config?.preferredMethod ?? "email",
          autoChaseEnabled: config?.autoChaseEnabled ?? false,
        },
      });
    })
  );

  // ── Send chase for a single invoice ───────────────────────────────────
  app.post(
    "/api/chasing/send/:invoiceId",
    authMiddleware,
    requireCustomer,
    strictBody(sendChaseSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { invoiceId } = req.params;
      const { id: userId, firmRole } = req.user!;

      const invoice = await findInvoiceForUser(userId, invoiceId, firmRole);
      if (!invoice) throw new DomainError("NOT_FOUND", 404, undefined, "Not found");

      const body = parseStrict(sendChaseSchema, req.body);

      const company = await storage.getCompany(invoice.companyId);
      const config = await storage.getChaseConfig(invoice.companyId);
      const language: ChaseLanguage = (body.language ??
        config?.defaultLanguage ??
        company?.locale ??
        "en") as ChaseLanguage;

      // Build aging row from this invoice + payments
      const payments = settledAsPayments(
        [invoice],
        await getInvoiceBalances(invoice.companyId, [invoice.id])
      );
      const row = buildAgingRow(
        {
          id: invoice.id,
          number: invoice.number,
          customerName: invoice.customerName,
          currency: invoice.currency,
          total: Number(invoice.total) || 0,
          dueDate: invoice.dueDate,
          status: invoice.status,
          contactId: invoice.contactId,
          chaseLevel: invoice.chaseLevel ?? 0,
          lastChasedAt: invoice.lastChasedAt,
          doNotChase: invoice.doNotChase ?? false,
          invoiceType: invoice.invoiceType,
        },
        payments.map((p) => ({ invoiceId: p.invoiceId, amount: Number(p.amount) || 0 }))
      );

      if (invoice.doNotChase) {
        return res.status(409).json({ message: "Invoice is marked do-not-chase" });
      }
      if (!isOverdueAndChaseable(row)) {
        return res.status(409).json({ message: "Invoice is not eligible for chasing", row });
      }

      const found = invoice.contactId ? await storage.getCustomerContact(invoice.contactId) : null;
      // A contact that belongs to another company is no contact at all.
      const contact = found && found.companyId === invoice.companyId ? found : null;
      if (
        contact?.doNotChase ||
        (invoice.contactId &&
          parseDoNotChaseList(config?.doNotChaseContactIds).includes(invoice.contactId))
      ) {
        return res.status(409).json({
          code: "CUSTOMER_DO_NOT_CHASE",
          message: "Customer is marked do-not-chase",
        });
      }

      const level = body.level ?? nextLevelFor(row, { maxLevel: config?.maxLevel ?? 4 });
      if (!level) {
        return res.status(409).json({ message: "Invoice has reached the maximum chase level" });
      }

      const template = await storage.getChaseTemplate(level, language, invoice.companyId);
      if (!template) {
        return res
          .status(500)
          .json({ message: `No template found for level ${level} (${language})` });
      }

      const ctx = contextForInvoice(
        row,
        contact
          ? { id: contact.id, name: contact.name, phone: contact.phone, email: contact.email }
          : null,
        {
          senderName: body.senderName ?? company?.name ?? "Accounting Team",
          paymentLink: body.paymentLink || "",
        }
      );
      const messageText = renderTemplate(template.body, { ...ctx });
      const subject = template.subject ? renderTemplate(template.subject, { ...ctx }) : null;

      // Atomically claim the chase slot — if another request just sent a
      // chase for this invoice, bail out with 409 instead of duplicating.
      const sentAt = new Date();
      const claimed = await storage.tryClaimChaseSlot(
        invoice.id,
        level,
        sentAt,
        CHASE_RACE_LOCKOUT_SECONDS,
        invoice.lastChasedAt ?? null
      );
      if (!claimed) {
        return res.status(409).json({
          message: "Another chase was just sent for this invoice — please wait a moment.",
        });
      }

      // Persist chase
      const chase = await storage.createPaymentChase({
        companyId: invoice.companyId,
        invoiceId: invoice.id,
        contactId: invoice.contactId ?? null,
        level,
        method: "manual",
        language,
        messageText,
        daysOverdueAtSend: row.daysOverdue,
        amountAtSend: row.outstanding,
        status: "sent",
        sentAt,
        triggeredBy: userId,
      });

      await recordAudit({
        userId,
        companyId: invoice.companyId,
        action: "chase.sent",
        entityType: "invoice",
        entityId: invoice.id,
        extra: { level, method: "manual", language, daysOverdue: row.daysOverdue },
        req,
      });

      log.info(
        `Chase L${level} (${language}/manual) recorded for invoice ${invoice.number} (company=${invoice.companyId})`
      );
      res.json({ chase, subject, message: messageText });
    })
  );

  // ── Bulk send ─────────────────────────────────────────────────────────
  app.post(
    "/api/chasing/bulk-send/:companyId",
    authMiddleware,
    requireCustomer,
    strictBody(bulkSendSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      const userId = req.user!.id;
      await assertCompanyReachable(req.user!, companyId);
      const body = parseStrict(bulkSendSchema, req.body);

      const company = await storage.getCompany(companyId);
      const config = await storage.getChaseConfig(companyId);
      const language: ChaseLanguage = (body.language ??
        config?.defaultLanguage ??
        company?.locale ??
        "en") as ChaseLanguage;
      const maxLevel = config?.maxLevel ?? 4;
      const frequency = config?.chaseFrequencyDays ?? 7;
      const restrictTo = body.invoiceIds ? new Set(body.invoiceIds) : null;

      const chaseableRows = await loadChaseableRows(companyId, config?.doNotChaseContactIds);
      const candidatesAll = chaseableRows
        .filter((r) => (restrictTo ? restrictTo.has(r.invoice.id) : true))
        .filter((r) => isFrequencyEligible(r.invoice.lastChasedAt, frequency));
      const truncated = candidatesAll.length > BULK_SEND_MAX;
      const candidates = truncated ? candidatesAll.slice(0, BULK_SEND_MAX) : candidatesAll;

      // Cache templates and contacts within a single bulk run. Without this,
      // 100 invoices at L2 would issue 100 redundant template lookups and
      // potentially many redundant contact lookups.
      const templateCache = new Map<string, Awaited<ReturnType<typeof storage.getChaseTemplate>>>();
      const contactCache = new Map<
        string,
        Awaited<ReturnType<typeof storage.getCustomerContact>>
      >();
      const getTemplate = async (level: number) => {
        const key = `${level}:${language}`;
        if (templateCache.has(key)) return templateCache.get(key)!;
        const tpl = await storage.getChaseTemplate(level, language, companyId);
        templateCache.set(key, tpl);
        return tpl;
      };
      const getContact = async (id: string | null | undefined) => {
        if (!id) return null;
        if (contactCache.has(id)) return contactCache.get(id)!;
        const found = await storage.getCustomerContact(id);
        // A contact that belongs to another company is no contact at all.
        const c = found && found.companyId === companyId ? found : undefined;
        contactCache.set(id, c);
        return c ?? null;
      };

      const results: Array<{
        invoiceId: string;
        level: number;
        status: string;
        error?: string;
      }> = [];
      // Without a configured provider the outbox would only park the mail as blocked_no_provider.
      // Skip every row before anything is queued, claimed or recorded.
      const providerReady = hasEmailProvider();
      const OUTBOX_LIVE = new Set(["queued", "sending", "sent", "delivered", "retrying"]);
      for (const row of candidates) {
        const level = nextLevelFor(row, { maxLevel });
        if (!providerReady) {
          results.push({
            invoiceId: row.invoice.id,
            level: level ?? 0,
            status: "skipped_no_provider",
          });
          continue;
        }
        if (!level) {
          results.push({ invoiceId: row.invoice.id, level: 0, status: "skipped_max_level" });
          continue;
        }
        const template = await getTemplate(level);
        if (!template) {
          results.push({ invoiceId: row.invoice.id, level, status: "skipped_no_template" });
          continue;
        }
        const contact = await getContact(row.invoice.contactId);
        // The customer may have opted out since the candidate query.
        if (contact?.doNotChase) {
          results.push({ invoiceId: row.invoice.id, level, status: "skipped_do_not_chase" });
          continue;
        }
        const ctx = contextForInvoice(
          row,
          contact
            ? { id: contact.id, name: contact.name, phone: contact.phone, email: contact.email }
            : null,
          {
            senderName: body.senderName ?? company?.name ?? "Accounting Team",
            paymentLink: body.paymentLink || "",
          }
        );
        const messageText = renderTemplate(template.body, { ...ctx });
        const subject = template.subject
          ? renderTemplate(template.subject, { ...ctx })
          : language === "ar"
            ? `تذكير بالدفع: الفاتورة ${row.invoice.number}`
            : `Payment reminder: invoice ${row.invoice.number}`;
        const to = contact?.email?.trim();
        if (!to) {
          results.push({ invoiceId: row.invoice.id, level, status: "skipped_no_email" });
          continue;
        }
        try {
          // Dead key: the idempotency key below only changes when the invoice's chase level or
          // last_chased_at changes. If a row with this key ended dead, bounced, complained or
          // cancelled (or is blocked_no_provider), every resend returns that row and is skipped
          // as skipped_outbox_refused until staff retry the outbox row (dead / blocked /
          // retrying only) or a new chase (a manual single send) moves last_chased_at on.
          // Order: queue the mail first, then claim the slot and record the chase. A refusal
          // records nothing and leaves the level alone. The claim and the record are separate
          // storage calls (not one transaction); a crash between them leaves a queued mail with
          // no chase row, and the idempotency key (invoice, level, last chase time) makes the
          // retry a duplicate rather than a second email.
          const mail = await sendEmail(to, subject, messageText, {
            fromName: company?.name,
            replyTo: company?.contactEmail ?? null,
            companyId,
            category: "reminder",
            relatedEntityType: "invoice",
            relatedEntityId: row.invoice.id,
            deliverNow: false,
            idempotencyKey: `chase:${row.invoice.id}:${level}:${row.invoice.lastChasedAt ? new Date(row.invoice.lastChasedAt).getTime() : 0}`,
          });
          // Accepted means a live outbox row. A duplicate key can hand back a dead, bounced or
          // cancelled row, and a blocked_no_provider row is never delivered.
          if (!mail.queued || !OUTBOX_LIVE.has(mail.status)) {
            results.push({
              invoiceId: row.invoice.id,
              level,
              status: "skipped_outbox_refused",
              ...(mail.error ? { error: mail.error } : {}),
            });
            continue;
          }
          const sentAt = new Date();
          // Atomic claim — if a concurrent run already queued this chase, skip.
          const claimed = await storage.tryClaimChaseSlot(
            row.invoice.id,
            level,
            sentAt,
            CHASE_RACE_LOCKOUT_SECONDS,
            // Compare-and-set on the value this run read: a concurrent run that already claimed
            // the invoice changed last_chased_at, so this claim loses.
            row.invoice.lastChasedAt ? new Date(row.invoice.lastChasedAt) : null
          );
          if (!claimed) {
            // The mail is already queued and may be delivered. The outbox has no per-row cancel
            // that is safe here: a concurrent run that read the same last_chased_at shares this
            // idempotency key, so it holds the same row and cancelling would drop its reminder.
            // Instead record the chase (level untouched) so the delivered mail has a history row.
            // One history row per outbox id: skip when a row for this outbox id already exists
            // (the `duplicate` flag only says the outbox row pre-existed, not who records it).
            if (!(await storage.chaseExistsForOutbox(companyId, mail.id!))) {
              await storage.createPaymentChase({
                companyId,
                invoiceId: row.invoice.id,
                contactId: row.invoice.contactId ?? null,
                level,
                method: "email",
                language,
                messageText,
                daysOverdueAtSend: row.daysOverdue,
                amountAtSend: row.outstanding,
                status: "queued",
                sentAt,
                triggeredBy: userId,
                meta: JSON.stringify({ outboxId: mail.id }),
              });
            }
            results.push({ invoiceId: row.invoice.id, level, status: "skipped_recent_chase" });
            continue;
          }
          // One history row per outbox id: a concurrent loser may already have recorded it.
          if (await storage.chaseExistsForOutbox(companyId, mail.id!)) {
            results.push({ invoiceId: row.invoice.id, level, status: "queued" });
            continue;
          }
          const chase = await storage.createPaymentChase({
            companyId,
            invoiceId: row.invoice.id,
            contactId: row.invoice.contactId ?? null,
            level,
            method: "email",
            language,
            messageText,
            daysOverdueAtSend: row.daysOverdue,
            amountAtSend: row.outstanding,
            status: "queued",
            sentAt,
            triggeredBy: userId,
            // Link to the outbox row so history can show its real delivery status.
            meta: JSON.stringify({ outboxId: mail.id }),
          });
          results.push({ invoiceId: row.invoice.id, level, status: "queued" });
          log.info(`Bulk chase L${level} for invoice ${row.invoice.number} (chase=${chase.id})`);
        } catch (e) {
          log.error(`Bulk chase failed for invoice ${row.invoice.id}: ${(e as Error).message}`);
          results.push({
            invoiceId: row.invoice.id,
            level,
            status: "failed",
            error: (e as Error).message,
          });
        }
      }

      await recordAudit({
        userId,
        companyId,
        action: "chase.bulk_queued",
        entityType: "company",
        entityId: companyId,
        extra: {
          queued: results.filter((r) => r.status === "queued").length,
          total: results.length,
        },
        req,
      });

      res.json({
        queued: results.filter((r) => r.status === "queued").length,
        skipped: results.filter((r) => r.status.startsWith("skipped")).length,
        failed: results.filter((r) => r.status === "failed").length,
        results,
        truncated,
        maxBatch: BULK_SEND_MAX,
        eligibleTotal: candidatesAll.length,
      });
    })
  );

  // ── Chase history ──────────────────────────────────────────────────────
  app.get(
    "/api/chasing/history/:companyId",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      await assertCompanyReachable(req.user!, companyId);
      const invoiceId = typeof req.query.invoiceId === "string" ? req.query.invoiceId : undefined;
      const sinceDays =
        typeof req.query.sinceDays === "string" ? Number(req.query.sinceDays) : undefined;
      const chases = await storage.getPaymentChasesByCompanyId(companyId, { invoiceId, sinceDays });
      // A queued email chase reports the linked outbox row's real status, not the status it
      // was created with (queued, emailed, blocked_no_provider, failed).
      const outboxIdOf = (meta: string | null): string | null => {
        if (!meta) return null;
        try {
          const id = (JSON.parse(meta) as { outboxId?: unknown }).outboxId;
          return typeof id === "string" ? id : null;
        } catch {
          return null;
        }
      };
      const linked = chases.map((c) => (c.method === "email" ? outboxIdOf(c.meta) : null));
      const statuses = await storage.getChaseOutboxStatuses(
        companyId,
        linked.filter((id): id is string => id !== null)
      );
      res.json(
        chases.map((c, i) => {
          const outbox = linked[i] ? statuses.get(linked[i]!) : undefined;
          return outbox ? { ...c, status: chaseStatusFromOutbox(outbox) } : c;
        })
      );
    })
  );

  // ── Effectiveness ──────────────────────────────────────────────────────
  app.get(
    "/api/chasing/effectiveness/:companyId",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      await assertCompanyReachable(req.user!, companyId);
      const sinceDays = typeof req.query.sinceDays === "string" ? Number(req.query.sinceDays) : 90;
      const chases = await storage.getPaymentChasesByCompanyId(companyId, { sinceDays });
      const stats = computeEffectiveness(
        chases.map((c) => ({
          invoiceId: c.invoiceId,
          level: c.level,
          sentAt: c.sentAt,
          paidAt: c.paidAt,
        }))
      );
      res.json(stats);
    })
  );

  // ── Templates ─────────────────────────────────────────────────────────
  app.get(
    "/api/chasing/templates/:companyId",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      await assertCompanyReachable(req.user!, companyId);
      const templates = await storage.getChaseTemplatesForCompany(companyId);
      res.json(templates);
    })
  );

  app.post(
    "/api/chasing/templates/:companyId",
    authMiddleware,
    requireCustomer,
    strictBody(upsertTemplateSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      await assertCompanyReachable(req.user!, companyId);
      const body = parseStrict(upsertTemplateSchema, req.body);
      const created = await storage.createChaseTemplate({
        companyId,
        level: body.level,
        language: body.language,
        subject: body.subject ?? null,
        body: body.body,
        isDefault: false,
      });
      res.json(created);
    })
  );

  app.patch(
    "/api/chasing/templates/:companyId/:id",
    authMiddleware,
    requireCustomer,
    strictBody(upsertTemplateSchema.partial()),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, id } = req.params;
      await assertCompanyReachable(req.user!, companyId);
      const patch = parseStrict(upsertTemplateSchema.partial(), req.body);
      // Storage filters by (id, companyId) — guarantees a caller scoped to
      // company A cannot mutate company B's (or a system-default) template.
      // Missing row could mean: doesn't exist, belongs to another tenant, or
      // is a system default. Return 404 so we don't leak which case applies.
      const updated = await storage.updateChaseTemplate(id, companyId, patch);
      if (!updated) {
        throw new DomainError("NOT_FOUND", 404, undefined, "Not found");
      }
      res.json(updated);
    })
  );

  app.delete(
    "/api/chasing/templates/:companyId/:id",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, id } = req.params;
      await assertCompanyReachable(req.user!, companyId);
      const removed = await storage.deleteChaseTemplate(id, companyId);
      if (!removed) {
        throw new DomainError("NOT_FOUND", 404, undefined, "Not found");
      }
      res.json({ success: true });
    })
  );

  // ── Config ────────────────────────────────────────────────────────────
  app.get(
    "/api/chasing/config/:companyId",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      await assertCompanyReachable(req.user!, companyId);
      const config = await storage.getChaseConfig(companyId);
      res.json(
        config ?? {
          companyId,
          autoChaseEnabled: false,
          chaseFrequencyDays: 7,
          maxLevel: 4,
          preferredMethod: "email",
          doNotChaseContactIds: "[]",
          defaultLanguage: "en",
        }
      );
    })
  );

  app.patch(
    "/api/chasing/config/:companyId",
    authMiddleware,
    requireCustomer,
    strictBody(updateConfigSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      await assertCompanyReachable(req.user!, companyId);
      const { doNotChaseContactIds, ...rest } = parseStrict(updateConfigSchema, req.body);
      const updated = await storage.upsertChaseConfig(companyId, {
        ...rest,
        ...(doNotChaseContactIds
          ? { doNotChaseContactIds: JSON.stringify(doNotChaseContactIds) }
          : {}),
      });
      res.json(updated);
    })
  );

  // ── Per-invoice do-not-chase toggle ────────────────────────────────────
  app.patch(
    "/api/chasing/invoice/:invoiceId/do-not-chase",
    authMiddleware,
    requireCustomer,
    strictBody(doNotChaseBodySchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { invoiceId } = req.params;
      const { id: userId, firmRole } = req.user!;
      const invoice = await findInvoiceForUser(userId, invoiceId, firmRole);
      if (!invoice) throw new DomainError("NOT_FOUND", 404, undefined, "Not found");
      const { doNotChase: value } = parseStrict(doNotChaseBodySchema, req.body);
      await storage.setInvoiceDoNotChase(invoiceId, value);
      res.json({ invoiceId, doNotChase: value });
    })
  );

  // ── Invoice chase history (timeline) ───────────────────────────────────
  app.get(
    "/api/chasing/invoice/:invoiceId/history",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { invoiceId } = req.params;
      const { id: userId, firmRole } = req.user!;
      const invoice = await findInvoiceForUser(userId, invoiceId, firmRole);
      if (!invoice) throw new DomainError("NOT_FOUND", 404, undefined, "Not found");
      const chases = await storage.getPaymentChasesByInvoiceId(invoiceId);
      res.json(chases);
    })
  );
}
