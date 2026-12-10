import { sql, eq } from "drizzle-orm";
import { invoiceHref } from "../../shared/app-links";
import { notificationCopy, renderServerCopy } from "../../shared/server-copy";
import { storage } from "../storage";
import { db, pool } from "../db";
import {
  invoices as invoicesTable,
  invoiceLines as invoiceLinesTable,
  recurringInvoices as recurringInvoicesTable,
  type Company,
  type Invoice,
  type ReminderSetting,
} from "../../shared/schema";
import { createLogger } from "../config/logger";
import { getEnv } from "../config/env";
import { errorCode } from "../errors";
import { recordAudit } from "./audit.service";
import { assertPeriodNotLocked, lockPeriodPolicy } from "./period-lock.service";
import { allocateInvoiceNumber } from "./invoice-numbering.service";
import { claimInvoiceSlot } from "./billing/invoice-quota";
import { invoiceLinesSchema, type InvoiceLineInput } from "../../shared/validators/invoices";
import { missingLineRefs, missingRefsMessage } from "./recurring-line-refs";
import { dueDateFromTerms, prepareSalesLines, termsFromDays } from "./invoice-lifecycle";
import { issueInvoice, resolveCustomerHeader } from "./invoice-posting.service";
import { getRate } from "./fx/rates";
import { documentCurrency, loadBaseCurrency } from "../ledger/currency";
import { fromFils, mulRate } from "../../shared/money";
import { uaeToday } from "../../shared/uae-date";
import { isCapabilityLive } from "../../shared/capabilities";
import { isFeatureDisabled } from "../config/pilot-exclusions";
import { generateInvoicePDF } from "./pdf-invoice.service";
import { resolveEmailLanguage } from "./email-layout";
import { buildReminderEmail, sendEmail, sendInvoiceEmail } from "./email.service";
import {
  auditScheduledSendBlocked,
  canCompanySendExternalEmail,
} from "./security/scheduled-send-gate";
import { registerOutboxJob, type OutgoingAttachment } from "../outbox";
import { registerGrowthTaskJob } from "./growth/task-generator";
import { registerEventOutboxJob } from "../platform/event-outbox";
import { registerLinkExpiryJob } from "./firm/link-expiry";
import { recoverStaleBatches } from "./migration-factory";
import { registerObjectDeletionJob } from "./object-deletion-queue";
import { registerNotificationEngine } from "./notification-engine.service";
import { sendTrialReminders } from "./billing/plan-choice";
import { purgeExpiredAuthTokens } from "./auth-tokens.service";
import { scanDueReportDeliveries } from "./report-delivery-scheduler.service";
import { listJobs, registerJob, startRegisteredJobs } from "../platform/job-registry";
import {
  automationWritesAllowed,
  companiesWithAutomationOff,
  recordAutomationRun,
  runForCompany,
} from "../platform/company-automations";
import { receivableOpenSql } from "../reporting/settlement";
import { advanceRunDate } from "../../shared/recurrence-date";

const log = createLogger("scheduler");

/**
 * Background scheduler. Every job goes through the job registry
 * (server/platform/job-registry.ts): per-job try/catch and overlap protection.
 *
 * W4-D: the payment-reminder scan is the dunning engine below (runDunningScan): it reads the
 * company's reminder_settings and contacts the CUSTOMER through the email outbox (and SMS when
 * a provider is configured), idempotently and with catch-up after missed runs. Staff in-app
 * reminders come from the notification engine (server/services/notification-engine.service.ts).
 */

// ---------------------------------------------------------------------------
// Dunning (W4-D: R16-02, R16-03, R16-17)
// ---------------------------------------------------------------------------
//
// The company's reminder_settings drive customer reminders:
//
//   invoice_due_soon   first level at dueDate − daysBeforeDue (default 3)
//   invoice_overdue    first level at dueDate + daysAfterDue (default 1)
//   payment_followup   first level at dueDate + daysAfterDue (default 7)
//
// Further levels follow every repeatIntervalDays, up to maxReminders (one level when no repeat
// interval is set). A level is due once today (UAE calendar date) is on or after its trigger
// date. Each run sends the HIGHEST due level not yet logged for (setting, invoice, channel) and
// logs lower unlogged due levels as "skipped" — so a missed day (downtime, restart) catches up
// with a single message instead of skipping or spamming. The log row is inserted first under a
// unique (setting, invoice, channel, level) key, so concurrent runs can never send twice.
//
// Eligible: issued invoices (sent | posted | partial) with an open balance, not credit notes,
// not doNotChase on the invoice or the contact. The customer is the invoice's contact (by id,
// never by name). Channels: email (outbox; bilingual template; invoice PDF; pay/view link),
// SMS (provider adapter; requires-external until a provider is configured), in-app (a note to
// the company's staff through the notification engine). No WhatsApp to customers.

type DunningChannel = "email" | "sms" | "in_app";

export interface DunningLevelPlan {
  level: number;
  triggerDate: string; // YYYY-MM-DD (UAE)
}

const DAY_MS = 86_400_000;
const uaeDate = (d: Date) => new Date(d.getTime() + 4 * 3_600_000).toISOString().slice(0, 10);
const addDays = (iso: string, n: number) =>
  new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** Pure: the levels of one reminder setting for an invoice due on `dueIso`. */
export function dunningLevels(
  setting: Pick<
    ReminderSetting,
    "reminderType" | "daysBeforeDue" | "daysAfterDue" | "repeatIntervalDays" | "maxReminders"
  >,
  dueIso: string
): DunningLevelPlan[] {
  let first: number;
  if (setting.reminderType === "invoice_due_soon") first = -(setting.daysBeforeDue ?? 3);
  else if (setting.reminderType === "invoice_overdue") first = setting.daysAfterDue ?? 1;
  else if (setting.reminderType === "payment_followup") first = setting.daysAfterDue ?? 7;
  else return [];
  const interval = setting.repeatIntervalDays ?? null;
  const count = interval ? Math.max(1, setting.maxReminders ?? 3) : 1;
  const levels: DunningLevelPlan[] = [];
  for (let i = 0; i < count; i++) {
    const offset = first + i * (interval ?? 0);
    // "Due soon" reminders stop at the due date.
    if (setting.reminderType === "invoice_due_soon" && offset > 0) break;
    levels.push({ level: i + 1, triggerDate: addDays(dueIso, offset) });
  }
  return levels;
}

/** Pure: which level to send today and which earlier levels to mark skipped. */
export function pickDunningLevel(
  levels: DunningLevelPlan[],
  todayIso: string,
  logged: Set<number>,
  opts: { dueIso: string; reminderType: string }
): { send: number | null; skip: number[] } {
  if (opts.reminderType === "invoice_due_soon" && todayIso > opts.dueIso) {
    return { send: null, skip: [] };
  }
  const due = levels.filter((l) => l.triggerDate <= todayIso).map((l) => l.level);
  if (!due.length) return { send: null, skip: [] };
  const highest = Math.max(...due);
  // Never go back: once a higher level was logged, lower ones are never sent.
  const maxLogged = logged.size ? Math.max(...logged) : 0;
  if (logged.has(highest) || highest <= maxLogged) return { send: null, skip: [] };
  return { send: highest, skip: due.filter((l) => l < highest && !logged.has(l)) };
}

export interface DunningSummary {
  companies: number;
  considered: number;
  sent: number;
  queued: number;
  blocked: number;
  skipped: number;
  failed: number;
}

interface EligibleInvoice {
  id: string;
  company_id: string;
  contact_id: string | null;
  number: string;
  due: string;
  open_fils: string;
}

/** SMS adapter boundary: a real provider only when configured; otherwise requires_external. */
async function sendDunningSms(
  to: string | null,
  text: string
): Promise<{ status: "sent" | "requires_external" | "failed"; error?: string }> {
  if (!to) return { status: "failed", error: "Customer has no phone number" };
  // T-pilot: DISABLED_FEATURES=smsMessaging. Belt and braces: the caller skips before this too.
  if (isFeatureDisabled("smsMessaging")) {
    return { status: "failed", error: "sms_messaging_disabled" };
  }
  if (!isCapabilityLive("sms")) return { status: "requires_external" };
  try {
    const sid = process.env.TWILIO_ACCOUNT_SID!;
    const auth = Buffer.from(`${sid}:${process.env.TWILIO_AUTH_TOKEN}`).toString("base64");
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        To: to,
        From: process.env.SMS_SENDER_ID || "",
        Body: text.slice(0, 600),
      }).toString(),
    });
    return res.ok ? { status: "sent" } : { status: "failed", error: `HTTP ${res.status}` };
  } catch (err) {
    return { status: "failed", error: (err as Error)?.message };
  }
}

async function eligibleInvoices(companyId: string): Promise<EligibleInvoice[]> {
  const { rows } = await pool.query(
    `SELECT i.id, i.company_id, i.contact_id, i.number,
            ((coalesce(i.due_date, i.date) + interval '4 hours')::date)::text AS due,
            ROUND(${receivableOpenSql("i")} * 100)::bigint::text AS open_fils
       FROM invoices i
       LEFT JOIN customer_contacts c ON c.id = i.contact_id
      WHERE i.company_id = $1
        AND i.status IN ('sent', 'posted', 'partial')
        AND i.invoice_type <> 'credit_note'
        AND i.do_not_chase = false
        AND coalesce(c.do_not_chase, false) = false`,
    [companyId]
  );
  return (rows as EligibleInvoice[]).filter((r) => Number(r.open_fils) > 0);
}

async function claimLog(args: {
  companyId: string;
  settingId: string;
  reminderType: string;
  invoiceId: string;
  contactId: string | null;
  channel: DunningChannel;
  level: number;
  status: string;
  recipientEmail?: string | null;
  recipientPhone?: string | null;
}): Promise<string | null> {
  const { rows } = await pool.query(
    `INSERT INTO reminder_logs (company_id, reminder_setting_id, reminder_type, related_entity_type,
            related_entity_id, recipient_email, recipient_phone, channel, status, attempt_number, level,
            contact_id)
     VALUES ($1, $2, $3, 'invoice', $4, $5, $6, $7, $8, $9, $9, $10)
     ON CONFLICT DO NOTHING RETURNING id`,
    [
      args.companyId,
      args.settingId,
      args.reminderType,
      args.invoiceId,
      args.recipientEmail ?? null,
      args.recipientPhone ?? null,
      args.channel,
      args.status,
      args.level,
      args.contactId,
    ]
  );
  return rows[0]?.id ?? null;
}

async function settleLog(
  id: string,
  patch: { status: string; error?: string | null; outboxId?: string | null; sent?: boolean }
) {
  await pool.query(
    `UPDATE reminder_logs SET status = $2, error_message = $3, outbox_id = coalesce($4, outbox_id),
            sent_at = CASE WHEN $5 THEN now() ELSE sent_at END
      WHERE id = $1`,
    [id, patch.status, patch.error ?? null, patch.outboxId ?? null, patch.sent === true]
  );
}

/** A view/pay link for the customer: the invoice share link (it shows Pay now when live). */
async function customerInvoiceLink(invoice: Invoice) {
  const token = await storage.ensureInvoiceShareToken(invoice);
  const { publicBaseUrl } = await import("./payments");
  return `${publicBaseUrl()}/view/invoice/${token}`;
}

async function dunCompany(companyId: string, now: Date, summary: DunningSummary): Promise<void> {
  const settings = (await storage.getReminderSettingsByCompanyId(companyId)).filter(
    (s) =>
      s.isEnabled &&
      ["invoice_due_soon", "invoice_overdue", "payment_followup"].includes(s.reminderType)
  );
  if (!settings.length) return;
  const invoices = await eligibleInvoices(companyId);
  if (!invoices.length) return;
  summary.companies++;
  const today = uaeDate(now);
  // Safe to narrow: `logged` is only read for keys built from these eligible invoices and enabled settings.
  const { rows: logRows } = await pool.query(
    `SELECT reminder_setting_id, related_entity_id, channel, level FROM reminder_logs
      WHERE company_id = $1 AND reminder_setting_id IS NOT NULL AND level IS NOT NULL
        AND related_entity_id = ANY($2::uuid[]) AND reminder_setting_id = ANY($3::uuid[])`,
    [companyId, invoices.map((i) => i.id), settings.map((s) => s.id)]
  );
  const logged = new Map<string, Set<number>>();
  for (const r of logRows) {
    const k = `${r.reminder_setting_id}:${r.related_entity_id}:${r.channel}`;
    if (!logged.has(k)) logged.set(k, new Set());
    logged.get(k)!.add(Number(r.level));
  }
  const company = await storage.getCompany(companyId);
  if (!company) return;

  for (const inv of invoices) {
    for (const setting of settings) {
      const channels: DunningChannel[] = [
        ...(setting.sendEmail ? (["email"] as const) : []),
        ...(setting.sendSms ? (["sms"] as const) : []),
        ...(setting.sendInApp ? (["in_app"] as const) : []),
      ];
      const levels = dunningLevels(setting, inv.due);
      for (const channel of channels) {
        const key = `${setting.id}:${inv.id}:${channel}`;
        const done = logged.get(key) ?? new Set<number>();
        const pick = pickDunningLevel(levels, today, done, {
          dueIso: inv.due,
          reminderType: setting.reminderType,
        });
        if (!pick.send) continue;
        summary.considered++;
        for (const lvl of pick.skip) {
          const id = await claimLog({
            companyId,
            settingId: setting.id,
            reminderType: setting.reminderType,
            invoiceId: inv.id,
            contactId: inv.contact_id,
            channel,
            level: lvl,
            status: "skipped",
          });
          if (id) {
            await settleLog(id, {
              status: "skipped",
              error: "Superseded by a later level (catch-up)",
            });
            summary.skipped++;
          }
        }
        await dunOne({ company, setting, inv, channel, level: pick.send, today, summary });
      }
    }
  }
}

async function dunOne(args: {
  company: Company;
  setting: ReminderSetting;
  inv: EligibleInvoice;
  channel: DunningChannel;
  level: number;
  today: string;
  summary: DunningSummary;
}): Promise<void> {
  const { company, setting, inv, channel, level, summary } = args;
  const contact = inv.contact_id ? await storage.getCustomerContact(inv.contact_id) : undefined;
  const logId = await claimLog({
    companyId: company.id,
    settingId: setting.id,
    reminderType: setting.reminderType,
    invoiceId: inv.id,
    contactId: inv.contact_id,
    channel,
    level,
    status: "pending",
    recipientEmail: channel === "email" ? (contact?.email ?? null) : null,
    recipientPhone: channel === "sms" ? (contact?.phone ?? null) : null,
  });
  if (!logId) return; // another run took this level
  const daysOverdue = Math.floor((Date.parse(args.today) - Date.parse(inv.due)) / DAY_MS);
  try {
    if (channel === "in_app") {
      const { notify } = await import("./notification-engine.service");
      await notify({
        companyId: company.id,
        type: "invoice.overdue",
        entityId: inv.id,
        eventKey: `dunning:${setting.id}:${inv.id}:${level}`,
        ...(contact
          ? notificationCopy(
              "notification.dunningReminder.title",
              "notification.dunningReminder.message",
              { level, number: inv.number, customer: contact.name }
            )
          : {
              title: renderServerCopy("notification.dunningReminder.title", {
                level,
                number: inv.number,
              }),
              message: renderServerCopy("notification.dunningNoContact.message", {
                number: inv.number,
              }),
            }),
        priority: daysOverdue > 14 ? "urgent" : daysOverdue > 0 ? "high" : "normal",
        relatedEntityType: "invoice",
        actionUrl: invoiceHref(inv.id),
      });
      await settleLog(logId, { status: "sent", sent: true });
      summary.sent++;
      return;
    }
    if (!contact) {
      await settleLog(logId, { status: "failed", error: "Invoice has no customer contact" });
      summary.failed++;
      return;
    }
    const invoice = await storage.getInvoice(inv.id, company.id);
    if (!invoice) return;
    const link = await customerInvoiceLink(invoice);
    if (channel === "sms") {
      // T-pilot: SMS is excluded from this deployment (DISABLED_FEATURES=smsMessaging): no
      // provider call, the level is settled as skipped with the reason.
      if (isFeatureDisabled("smsMessaging")) {
        log.info(
          { companyId: company.id, invoiceId: inv.id, level },
          "Dunning SMS skipped: smsMessaging is disabled (DISABLED_FEATURES)"
        );
        await settleLog(logId, { status: "skipped", error: "sms_messaging_disabled" });
        summary.skipped++;
        return;
      }
      const r = await sendDunningSms(
        contact.phone ?? null,
        `${company.name}: invoice ${invoice.number}, ${invoice.currency} ${fromFils(Number(inv.open_fils))} ${daysOverdue > 0 ? "overdue" : "due"}. ${link}`
      );
      await settleLog(logId, {
        status: r.status,
        error: r.error ?? null,
        sent: r.status === "sent",
      });
      if (r.status === "sent") summary.sent++;
      else if (r.status === "requires_external") summary.blocked++;
      else summary.failed++;
      return;
    }
    if (!contact.email) {
      await settleLog(logId, { status: "failed", error: "Customer has no email address" });
      summary.failed++;
      return;
    }
    // T-361: the route gate never sees scheduler sends; an unverified owner may not email customers.
    // Deliberate trade-off: the blocked level is settled as "skipped" and is not re-sent after the
    // owner verifies. One audit row per level, and no hourly retry spam while unverified.
    const gate = await canCompanySendExternalEmail(company.id);
    if (!gate.allowed) {
      await auditScheduledSendBlocked({
        companyId: company.id,
        decision: gate,
        source: "dunning",
        entityType: "invoice",
        entityId: inv.id,
      });
      await settleLog(logId, {
        status: "skipped",
        error: "Sender email address is not verified",
      });
      summary.skipped++;
      return;
    }
    const language = resolveEmailLanguage(setting.language, contact.preferredLanguage);
    const { sharedInvoicePayment } = await import("./payments");
    const openFils = Number(inv.open_fils);
    const { subject, html, text } = buildReminderEmail({
      invoice,
      company,
      customerName: contact.name,
      customerNameAr: contact.nameAr ?? null,
      openFils,
      level,
      daysOverdue,
      payUrl:
        setting.includePayLink && sharedInvoicePayment(invoice, openFils).available ? link : null,
      portalUrl: link,
      language,
      customSubject: setting.emailSubject,
      customTemplate: setting.emailTemplate,
    });
    const attachments: OutgoingAttachment[] = [];
    if (setting.attachPdf) {
      const lines = await storage.getInvoiceLinesByInvoiceId(invoice.id);
      const { invoicePdfOptions } = await import("../routes/invoices.routes");
      attachments.push({
        filename: `invoice-${invoice.number}.pdf`,
        content: await generateInvoicePDF(
          invoice,
          lines,
          company,
          await invoicePdfOptions(invoice)
        ),
        contentType: "application/pdf",
      });
    }
    const r = await sendEmail(contact.email, subject, text, {
      html,
      fromName: company.name,
      replyTo: company.contactEmail ?? null,
      companyId: company.id,
      category: "reminder",
      relatedEntityType: "invoice",
      relatedEntityId: invoice.id,
      attachments,
      idempotencyKey: `dunning:${setting.id}:${invoice.id}:${level}`,
    });
    await settleLog(logId, {
      status: r.status,
      error: r.sent ? null : (r.error ?? null),
      outboxId: r.id ?? null,
      sent: r.sent,
    });
    await db
      .update(invoicesTable)
      .set({
        reminderCount: sql`${invoicesTable.reminderCount} + 1`,
        lastReminderSentAt: new Date(),
      })
      .where(eq(invoicesTable.id, invoice.id));
    if (r.sent) summary.sent++;
    else if (r.status === "blocked_no_provider") summary.blocked++;
    else summary.queued++;
  } catch (err) {
    log.error({ err, invoiceId: inv.id, settingId: setting.id }, "Dunning reminder failed");
    await settleLog(logId, { status: "failed", error: (err as Error)?.message ?? "error" });
    summary.failed++;
  }
}

/**
 * Run dunning for every company (or one). Idempotent: safe to run any number of times a day.
 */
export async function runDunningScan(
  now: Date = new Date(),
  opts: { companyId?: string } = {}
): Promise<DunningSummary> {
  const summary: DunningSummary = {
    companies: 0,
    considered: 0,
    sent: 0,
    queued: 0,
    blocked: 0,
    skipped: 0,
    failed: 0,
  };
  const ids = opts.companyId
    ? [opts.companyId]
    : (
        await pool.query(
          `SELECT DISTINCT company_id FROM reminder_settings WHERE is_enabled = true`
        )
      ).rows.map((r: { company_id: string }) => r.company_id);
  for (const companyId of ids) {
    try {
      // An explicit run bypasses the Automations switch, but still needs write entitlement.
      if (opts.companyId) {
        if (await automationWritesAllowed(companyId, now)) {
          await dunCompany(companyId, now, summary);
        }
      } else {
        const before = { sent: summary.sent, queued: summary.queued };
        await runForCompany(
          "paymentReminders",
          companyId,
          () => dunCompany(companyId, now, summary),
          () => ({ sent: summary.sent - before.sent, queued: summary.queued - before.queued })
        );
      }
    } catch (err) {
      log.error({ err, companyId }, "Dunning scan failed for company");
    }
  }
  return summary;
}

// ---------------------------------------------------------------------------
// Scheduler entry point
// ---------------------------------------------------------------------------

/**
 * Built-in jobs owned by this module. Other modules call registerJob()
 * themselves (server/platform/job-registry.ts); initScheduler only starts
 * what is registered, each with per-job try/catch and overlap protection.
 */
function registerBuiltInJobs() {
  const builtIns = [
    {
      // Hourly: scan for payment-related engagement triggers
      name: "engagement.paymentReminderScan",
      cron: "0 * * * *",
      run: async () => {
        const summary = await runDunningScan();
        if (summary.considered) log.info(summary, "Dunning scan complete");
      },
    },
    {
      // Every 30 minutes: autonomous GL classification scan
      name: "gl.autonomousClassificationScan",
      cron: "*/30 * * * *",
      run: async () => {
        log.info("Running autonomous GL classification scan...");
        try {
          const { scanAndClassifyAllCompanies } = await import("../services/autonomous-gl.service");
          await scanAndClassifyAllCompanies();
          log.info("Autonomous GL classification scan complete");
        } catch (err: unknown) {
          const code = (err as { code?: unknown } | null)?.code;
          // If the module doesn't exist yet, log and skip gracefully
          if (code === "MODULE_NOT_FOUND" || code === "ERR_MODULE_NOT_FOUND") {
            log.info("autonomous-gl.service not available yet — skipping GL scan");
            return;
          }
          throw err;
        }
      },
    },
    {
      // Every 5 minutes: give back AI GL queue claims whose worker died (T-067). Queue rows only.
      name: "gl.releaseStaleClaims",
      cron: "*/5 * * * *",
      run: async () => {
        const { releaseStaleQueueClaims } = await import("../services/autonomous-gl.service");
        const r = await releaseStaleQueueClaims();
        if (r.released || r.adopted) log.info(r, "AI GL stale claims swept");
      },
    },
    {
      // Daily at 06:00 UTC: generate recurring invoices that are due
      name: "invoices.recurringGeneration",
      cron: "0 6 * * *",
      run: async () => {
        log.info("Running daily recurring invoice generation...");
        await generateDueRecurringInvoices();
        log.info("Daily recurring invoice generation complete");
      },
    },
    {
      // Hourly: sweep expired auth tokens (blacklist, password reset, email verify)
      name: "auth.expiredTokenSweep",
      cron: "15 * * * *",
      run: async () => {
        const result = await purgeExpiredAuthTokens();
        if (result.blacklist + result.passwordReset + result.emailVerification > 0) {
          log.info(result, "Purged expired auth tokens");
        }
      },
    },
    {
      // Hourly: queue due report delivery subscriptions after readiness checks
      name: "reports.deliveryScan",
      cron: "20 * * * *",
      run: async () => {
        log.info("Running report delivery subscription scan...");
        await scanDueReportDeliveries();
        log.info("Report delivery subscription scan complete");
      },
    },
  ];
  const already = new Set(listJobs().map((j) => j.name));
  for (const job of builtIns) if (!already.has(job.name)) registerJob(job);
  // W4-D: outbox delivery worker + notification scans (idempotent registration).
  registerOutboxJob();
  // F8: durable domain-event dispatcher.
  registerEventOutboxJob();
  // B1: practice links past their end date are ended like a revoke.
  registerLinkExpiryJob();
  // B3: a migration batch left in posting/reversing by a restart is recovered (stale claim).
  if (!already.has("migration.recoverStaleBatches")) {
    registerJob({
      name: "migration.recoverStaleBatches",
      cron: "*/10 * * * *",
      description: "Unwind or finish migration batches whose posting or reversal stalled",
      run: async () => {
        const r = await recoverStaleBatches();
        if (r.recovered || r.failed) log.info(r, "Stale migration batches swept");
      },
    });
  }
  // C3: growth acquisition task generator (internal tasks only; off unless GROWTH_TASKS_JOB_ENABLED=true).
  registerGrowthTaskJob();
  registerNotificationEngine();
  // STEP4: trial-ending / trial-ended reminders to company owners (outbox, idempotent).
  if (!already.has("billing.trialReminders")) {
    registerJob({
      name: "billing.trialReminders",
      cron: "17 5 * * *", // 09:17 Dubai
      description: "Daily: email owners 3 days before and the day after a free trial ends",
      run: async () => {
        await sendTrialReminders(new Date());
      },
    });
  }
  // S8: report-artifact objects queued for deletion when their rows go away.
  registerObjectDeletionJob();
}

export function initScheduler() {
  if (!getEnv().BACKGROUND_JOBS_ENABLED) {
    log.info(
      "Background jobs disabled (BACKGROUND_JOBS_ENABLED=false): no scheduled jobs or outbox pollers started"
    );
    return;
  }
  log.info("Initializing background scheduler...");
  registerBuiltInJobs();
  const started = startRegisteredJobs();
  log.info(
    { jobs: started },
    "Scheduler initialized — payment scans hourly, GL scans every 30min, recurring invoices daily at 06:00 UTC, auth-token sweep hourly, report delivery scan hourly"
  );
}

// ---------------------------------------------------------------------------
// Recurring invoice generation
// ---------------------------------------------------------------------------

/**
 * Advances a date by the given recurring interval.
 */
function advanceByInterval(date: Date, interval: string): Date {
  const next = advanceRunDate(date.toISOString().slice(0, 10), interval);
  return next ? new Date(`${next}T00:00:00.000Z`) : new Date(date);
}

/**
 * Reads the `recurring_invoices` table for active templates whose
 * `next_run_date` has arrived, generates a fresh invoice for each (with the
 * matching revenue-recognition journal entry), and advances the template's
 * `next_run_date` atomically.
 *
 * Idempotency: each template row is "claimed" via a CAS update on
 * next_run_date. If two cron invocations overlap, only one will succeed in
 * the claim and proceed to generate. The other will see the row's
 * next_run_date already advanced and fall out of the due query on the next
 * pass.
 *
 * Why we no longer scan invoices.is_recurring: that approach was a parallel
 * subsystem that the recurring-invoices.routes.ts API never wrote to, so
 * recurring schedules created through the UI were never picked up.
 */
/** Most periods one template may catch up in a single tick; the rest follow on the next tick. */
const MAX_CATCH_UP_PERIODS_PER_TICK = 24;

export async function generateDueRecurringInvoices(): Promise<number> {
  // Process one template at a time, holding a row lock per iteration so
  // concurrent cron runners can't pick the same template (SELECT ... FOR
  // UPDATE SKIP LOCKED). With SKIP LOCKED only one runner ever processes a
  // template, so the FTA sequential allocator can be used safely.
  //
  // `seen` prevents infinite loops: a skipped template (period lock, missing
  // rate, invalid lines disabled, ...) leaves next_run_date untouched, so the
  // SELECT would re-pick the same row in this tick.
  //
  // W3-A (R03-12, R03-23): lines are re-validated with the invoice line
  // contract, totals come from document-totals (fils, discounts, supply
  // types), the invoice carries the FX rate at generation (fx.getRate for the
  // company), and the revenue entry is posted through invoice-posting
  // (supply-type split, ledger kernel) — never with custom JE code. Each
  // template chooses draft vs auto-issue and optional auto-send; the outcome
  // is recorded honestly on the template (last_run_status / message).
  let processed = 0;
  const seen = new Set<string>();
  // WQ7: templates of companies that switched "Recurring invoices" off are skipped this tick.
  const off = await companiesWithAutomationOff("recurringInvoices");
  if (off.size) {
    const skipped = await pool.query(
      `SELECT id FROM recurring_invoices WHERE company_id::text = ANY($1::text[])`,
      [[...off]]
    );
    for (const row of skipped.rows as Array<{ id: string }>) seen.add(String(row.id));
  }
  const generatedBy = new Map<string, number>();
  // Catch-up: periods handled per template this tick, and the draft invoices created for missed
  // (older) periods, summarised on the template and in the audit log at the end of the tick.
  const periodsThisTick = new Map<string, number>();
  const catchUpDrafts = new Map<string, { companyId: string; periods: string[]; ids: string[] }>();

  while (true) {
    type ProcessResult =
      | null
      | { skipped: true }
      | {
          skipped: false;
          template: typeof recurringInvoicesTable.$inferSelect;
          invoice: typeof invoicesTable.$inferSelect;
          /** The template has more due periods this tick: fetch it again (catch-up). */
          again: boolean;
          /** A missed (older) period: created as a draft for review, never issued or sent. */
          catchUpPeriod: string | null;
        };

    let result: ProcessResult;
    let claimed = false;
    try {
      result = await db.transaction(async (tx: typeof db) => {
        const template = await storage.fetchAndLockNextDueRecurringInvoice(tx, Array.from(seen));
        if (!template) return null;
        seen.add(template.id);
        claimed = true;
        const now = new Date();
        if (!(await automationWritesAllowed(template.companyId, now, tx))) {
          return { skipped: true };
        }
        const note = async (status: string, message: string, disable = false) => {
          await tx
            .update(recurringInvoicesTable)
            .set({
              lastRunStatus: status,
              lastRunMessage: message,
              lastRunAt: now,
              ...(disable ? { isActive: false } : {}),
            })
            .where(eq(recurringInvoicesTable.id, template.id));
          return { skipped: true as const };
        };

        // The end date is a calendar day and INCLUSIVE. Each pass handles one period: the period
        // whose run date is `template.nextRunDate`. A template that fell behind is fetched again
        // (see `again`) until every period up to min(today, end date) is handled. The latest such
        // period (the current one) behaves as always: dated today, issued when the template
        // auto-issues. Every older missed period becomes a DRAFT dated today with supply_date set
        // to the period, for the user to review and issue (nothing is backdated, posted or sent).
        // Compare calendar days, not instants.
        const todayDubai = uaeToday(now);
        const runDay = new Date(template.nextRunDate).toISOString().slice(0, 10);
        const endDay = template.endDate
          ? new Date(template.endDate).toISOString().slice(0, 10)
          : null;
        if (endDay && runDay > endDay) {
          log.info({ templateId: template.id }, "Recurring template past endDate - disabled");
          return note("ended", "End date reached; template disabled", true);
        }
        const advancedNextRunDate = advanceByInterval(
          new Date(template.nextRunDate),
          template.frequency
        );
        const advancedDay = advancedNextRunDate.toISOString().slice(0, 10);
        // Deactivate once the next run would fall after the (inclusive) end date.
        const finished = endDay !== null && advancedDay > endDay;
        const hasLaterPeriod = !finished && advancedDay <= todayDubai;
        const again =
          hasLaterPeriod &&
          (periodsThisTick.get(template.id) ?? 0) + 1 < MAX_CATCH_UP_PERIODS_PER_TICK;
        const catchUpPeriod = hasLaterPeriod ? runDay : null;

        let parsedLines: InvoiceLineInput[];
        try {
          parsedLines = invoiceLinesSchema.parse(JSON.parse(template.linesJson));
        } catch (err) {
          log.error(
            { err, templateId: template.id },
            "Recurring template has invalid lines — disabling"
          );
          return note("invalid", "Template lines are invalid; template disabled", true);
        }
        // T-1080: a deleted product, cost centre or income account is reported on the template
        // (it is not billed until edited) instead of failing on the insert with only a log line.
        const gone = await missingLineRefs(tx, template.companyId, parsedLines);
        if (gone.length > 0) return note("invalid", missingRefsMessage(gone));
        let prepared: ReturnType<typeof prepareSalesLines>;
        try {
          prepared = prepareSalesLines(
            parsedLines.map((l) => ({
              description: l.description,
              quantity: l.quantity,
              unitPrice: l.unitPrice,
              vatRate: l.vatRate,
              vatSupplyType: l.vatSupplyType ?? null,
              discountType: l.discountType ?? null,
              discountValue: l.discountValue ?? null,
              productId: l.productId ?? null,
              costCenterId: l.costCenterId ?? null,
              // T-1080: the template keeps the source invoice's income account and margin scheme.
              revenueAccountId: l.revenueAccountId ?? null,
              marginScheme: l.marginScheme ?? false,
              marginPurchaseCost: l.marginScheme ? (l.marginPurchaseCost ?? null) : null,
            }))
          );
        } catch (err) {
          return note("invalid", `Template lines are invalid: ${(err as Error)?.message}`, true);
        }

        const dateIso = todayDubai;
        const invoiceDate = new Date(`${dateIso}T00:00:00.000Z`);
        await lockPeriodPolicy(tx, template.companyId, "shared");
        try {
          await assertPeriodNotLocked(template.companyId, invoiceDate, tx);
        } catch (err) {
          const code = errorCode(err);
          if (code !== "PERIOD_LOCKED" && code !== "PERIOD_SOFT_LOCKED") throw err;
          log.warn(
            { code, templateId: template.id },
            "Skipping recurring invoice generation — target period is locked"
          );
          return note("period_locked", "Target period is locked; will retry");
        }

        try {
          await claimInvoiceSlot(tx, template.companyId);
        } catch (err) {
          if (errorCode(err) !== "INVOICE_LIMIT_REACHED") throw err;
          return note(
            "invoice_limit",
            "The plan's monthly invoice allowance is used up; will retry next month or after an upgrade"
          );
        }

        // T-2011: convert to the company base currency (tenant rates), not a literal AED.
        const baseCurrency = await loadBaseCurrency(template.companyId, tx);
        const currency = documentCurrency(template.currency, baseCurrency);
        let rate = 1;
        if (currency !== baseCurrency) {
          try {
            rate = (await getRate(template.companyId, currency, baseCurrency, dateIso, { tx }))
              .rate;
          } catch (err) {
            return note(
              "no_exchange_rate",
              `No ${currency}→${baseCurrency} rate for ${dateIso}: ${(err as Error)?.message ?? "missing"}; will retry`
            );
          }
        }

        let header;
        try {
          header = await resolveCustomerHeader(
            template.companyId,
            {
              contactId: template.contactId,
              customerName: template.customerName,
              customerTrn: template.customerTrn,
              customerAddress: template.customerAddress,
              paymentTerms: template.paymentTerms,
              placeOfSupplyEmirate: template.placeOfSupplyEmirate,
              date: dateIso,
            },
            { dueDateFromTerms, termsFromDays },
            tx
          );
        } catch {
          return note("invalid", "Template contact no longer exists; template disabled", true);
        }

        const { rows, totals } = prepared;
        const newNumber = await allocateInvoiceNumber(
          template.companyId,
          "invoice",
          invoiceDate,
          tx
        );
        const baseFils =
          totals.totalFils === 0
            ? 0
            : currency === baseCurrency
              ? totals.totalFils
              : mulRate(totals.totalFils, rate);
        const [insertedInvoice] = await tx
          .insert(invoicesTable)
          .values({
            companyId: template.companyId,
            number: newNumber,
            customerName: header.customerName,
            customerTrn: header.customerTrn,
            customerAddress: header.customerAddress,
            contactId: header.contactId,
            paymentTerms: header.paymentTerms,
            dueDate: header.dueDate ? new Date(`${header.dueDate}T00:00:00.000Z`) : null,
            placeOfSupplyEmirate: header.placeOfSupplyEmirate,
            date: invoiceDate,
            supplyDate: catchUpPeriod ? new Date(`${catchUpPeriod}T00:00:00.000Z`) : null,
            // Customer-safe: invoice notes reach the UBL cbc:Note and the buyer. The template link
            // and the "review and issue" instruction live only in the audit row and last-run message.
            notes: catchUpPeriod ? `Services for the period starting ${catchUpPeriod}` : null,
            currency,
            exchangeRate: rate,
            baseCurrencyAmount: Number(fromFils(baseFils)),
            subtotal: Number(fromFils(totals.subtotalFils)),
            vatAmount: Number(fromFils(totals.vatFils)),
            total: Number(fromFils(totals.totalFils)),
            discountAmount: Number(fromFils(totals.discountFils)),
            status: "draft",
            invoiceType: "invoice",
            source: "recurring",
          })
          .returning();
        for (const r of rows) {
          await tx.insert(invoiceLinesTable).values({
            invoiceId: insertedInvoice.id,
            description: r.description,
            quantity: r.quantity,
            unitPrice: r.unitPrice,
            vatRate: r.vatRate,
            vatSupplyType: r.vatSupplyType,
            discountType: r.discountType,
            discountValue: r.discountValue,
            discountAmount: r.discountAmount,
            netAmount: r.netAmount,
            productId: r.productId,
            costCenterId: r.costCenterId,
            revenueAccountId: r.revenueAccountId,
            marginScheme: r.marginScheme,
            marginPurchaseCost: r.marginPurchaseCost,
          });
        }

        await tx
          .update(recurringInvoicesTable)
          .set({
            ...(finished ? { isActive: false } : {}),
            nextRunDate: advancedNextRunDate,
            lastGeneratedInvoiceId: insertedInvoice.id,
            totalGenerated: sql`${recurringInvoicesTable.totalGenerated} + 1`,
            lastRunStatus: catchUpPeriod ? "catch_up_draft" : "generated",
            lastRunMessage: catchUpPeriod
              ? `Created ${newNumber} as a draft for the missed ${catchUpPeriod} period - review and issue it`
              : `Generated ${newNumber} as draft`,
            lastRunAt: now,
          })
          .where(eq(recurringInvoicesTable.id, template.id));

        if (catchUpPeriod) {
          // One audit row per draft, committed or rolled back with the draft itself, so a crash
          // mid-tick never leaves a draft without its trail.
          await recordAudit({
            companyId: template.companyId,
            action: "recurring_invoice.catch_up_drafts",
            entityType: "recurring_invoice",
            entityId: template.id,
            after: { period: catchUpPeriod, invoiceId: insertedInvoice.id, number: newNumber },
            extra: {
              message: `Created draft ${newNumber} for the missed ${catchUpPeriod} period - review and issue it`,
            },
            tx,
          });
        }

        return {
          skipped: false as const,
          template,
          invoice: insertedInvoice,
          again,
          catchUpPeriod,
        };
      });
    } catch (err) {
      // Per-template error boundary: one failure must not starve the others.
      // A failure before a template was claimed (the queue query itself) would
      // repeat forever, so stop the tick instead.
      log.error({ err }, "Recurring invoice tx failed for one template — continuing with others");
      if (!claimed) break;
      continue;
    }

    if (result === null) break;
    processed++;
    if (result.skipped) continue;

    const { template, invoice } = result;
    periodsThisTick.set(template.id, (periodsThisTick.get(template.id) ?? 0) + 1);
    if (result.again) seen.delete(template.id);
    if (result.catchUpPeriod) {
      const entry = catchUpDrafts.get(template.id) ?? {
        companyId: template.companyId,
        periods: [],
        ids: [],
      };
      entry.periods.push(result.catchUpPeriod);
      entry.ids.push(invoice.id);
      catchUpDrafts.set(template.id, entry);
      continue;
    }
    generatedBy.set(template.companyId, (generatedBy.get(template.companyId) ?? 0) + 1);
    const outcome = await finishGeneratedInvoice(template, invoice);
    await db
      .update(recurringInvoicesTable)
      .set({ lastRunStatus: outcome.status, lastRunMessage: outcome.message })
      .where(eq(recurringInvoicesTable.id, template.id));
    log.info(
      { templateId: template.id, newInvoiceId: invoice.id, outcome: outcome.status },
      "Generated recurring invoice from template"
    );
  }

  for (const [templateId, drafts] of catchUpDrafts) {
    await summariseCatchUpDrafts(templateId, drafts);
  }
  for (const [companyId, generated] of generatedBy) {
    await recordAutomationRun("recurringInvoices", companyId, "ok", { generated });
  }
  log.info({ processed }, "Recurring invoice generation cycle complete");
  return processed;
}

/**
 * Missed periods were created as drafts: say so on the template (keeping the current period's
 * outcome when one was issued in the same tick) and the per-draft audit rows are written inside each period's transaction.
 */
async function summariseCatchUpDrafts(
  templateId: string,
  drafts: { companyId: string; periods: string[]; ids: string[] }
): Promise<void> {
  try {
    const n = drafts.periods.length;
    const summary = `Created ${n} draft invoice${n === 1 ? "" : "s"} for missed periods ${drafts.periods.join(", ")} - review and issue them`;
    const [row] = await db
      .select({
        status: recurringInvoicesTable.lastRunStatus,
        message: recurringInvoicesTable.lastRunMessage,
      })
      .from(recurringInvoicesTable)
      .where(eq(recurringInvoicesTable.id, templateId));
    const catchUpOnly = !row || row.status === "catch_up_draft";
    await db
      .update(recurringInvoicesTable)
      .set({
        ...(catchUpOnly ? { lastRunStatus: "catch_up_drafts" } : {}),
        lastRunMessage: catchUpOnly || !row?.message ? summary : `${row.message} | ${summary}`,
      })
      .where(eq(recurringInvoicesTable.id, templateId));
  } catch (err) {
    log.error({ err, templateId }, "Could not record the recurring catch-up draft summary");
  }
}

/**
 * After the draft is committed: issue it when the template auto-issues (posts
 * revenue through invoice-posting with the supply-type split), then email it
 * when auto-send is on. Every outcome is reported honestly — an issued invoice
 * with no email provider is "issued_not_sent", never "sent".
 */
export async function finishGeneratedInvoice(
  template: typeof recurringInvoicesTable.$inferSelect,
  invoice: typeof invoicesTable.$inferSelect
): Promise<{ status: string; message: string }> {
  if (!template.autoIssue) {
    return { status: "generated", message: `Generated ${invoice.number} as a draft for review` };
  }
  const owners = await storage.getCompanyUsersByCompanyId(template.companyId);
  const owner = owners.find((u: { role?: string }) => u.role === "owner") ?? owners[0];
  if (!owner) {
    return {
      status: "issue_failed",
      message: `Generated ${invoice.number} as a draft: no company user to attribute the posting to`,
    };
  }
  try {
    const issued = await issueInvoice(invoice.id, template.companyId, owner.userId, "sent");
    if (issued.rateOverride) {
      // Same trail as the status route: the booked rate replaced the draft's. System actor (no
      // userId), like the catch-up draft audit above; the template names the source.
      await recordAudit({
        companyId: template.companyId,
        action: "invoice.status_change",
        entityType: "invoice",
        entityId: invoice.id,
        before: { status: invoice.status },
        after: { status: issued.invoice.status, rateOverride: issued.rateOverride },
        extra: { recurringInvoiceId: template.id, automated: true },
      });
    }
  } catch (err) {
    log.error({ err, invoiceId: invoice.id }, "Recurring invoice could not be issued");
    return {
      status: "issue_failed",
      message: `Generated ${invoice.number} as a draft; issuing failed: ${(err as Error)?.message}`,
    };
  }
  if (!template.autoSend) {
    return { status: "issued", message: `Issued ${invoice.number}` };
  }
  if (!template.sendToEmail) {
    return {
      status: "issued_not_sent",
      message: `Issued ${invoice.number}; not emailed: the template has no recipient`,
    };
  }
  // T-361: the invoice is issued as before; only the customer email waits for a verified sender.
  const gate = await canCompanySendExternalEmail(template.companyId);
  if (!gate.allowed) {
    await auditScheduledSendBlocked({
      companyId: template.companyId,
      decision: gate,
      source: "recurring_invoice",
      entityType: "invoice",
      entityId: invoice.id,
    });
    return {
      status: "issued_not_sent",
      message: `Issued ${invoice.number}; not emailed: verify the account email address to send invoices`,
    };
  }
  try {
    const company = await storage.getCompany(template.companyId);
    const fresh = await storage.getInvoice(invoice.id, template.companyId);
    const lines = await storage.getInvoiceLinesByInvoiceId(invoice.id);
    if (!company || !fresh) throw new Error("invoice or company missing");
    // Same template branding, document language and contact fallback as every customer PDF.
    const { invoicePdfOptions } = await import("../routes/invoices.routes");
    const pdf = await generateInvoicePDF(fresh, lines, company, await invoicePdfOptions(fresh));
    // WQ1 (7.13): always through the durable outbox. With no provider the email is queued
    // (blocked_no_provider) and delivered once one is configured — never reported as sent.
    const contact = fresh.contactId ? await storage.getCustomerContact(fresh.contactId) : null;
    const result = await sendInvoiceEmail(
      template.sendToEmail,
      fresh,
      company,
      pdf,
      undefined,
      undefined,
      {
        throwOnFailure: false,
        language: resolveEmailLanguage(null, contact?.preferredLanguage),
        customerNameAr: contact?.nameAr ?? null,
      }
    );
    if (!result.sent) {
      return {
        status: "issued_not_sent",
        message:
          result.status === "blocked_no_provider" || !isCapabilityLive("email")
            ? `Issued ${invoice.number}; email to ${template.sendToEmail} queued: no email provider is configured`
            : `Issued ${invoice.number}; email to ${template.sendToEmail} queued (${result.status})`,
      };
    }
    return {
      status: "sent",
      message: `Issued ${invoice.number} and emailed ${template.sendToEmail}`,
    };
  } catch (err) {
    return {
      status: "issued_not_sent",
      message: `Issued ${invoice.number}; email failed: ${(err as Error)?.message}`,
    };
  }
}
