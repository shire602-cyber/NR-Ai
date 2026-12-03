// DatabaseStorage part: Email intake, client notes, engagements, service invoices, FTA emails, subscriptions, backups and payment chasing.
// Domain classes are chained with `extends` and composed into DatabaseStorage in
// server/storage.ts (R20-09); import `storage` from "./storage", not these classes.

import {
  backups,
  chaseConfigs,
  chaseTemplates,
  clientEmailSources,
  clientNotes,
  emailIntakeDocuments,
  emailIntakeMessages,
  emailOutbox,
  engagements,
  ftaEmails,
  invoices,
  paymentChases,
  planPrices,
  serviceInvoiceLines,
  serviceInvoices,
  subscriptions,
  type Backup,
  type ChaseConfig,
  type ChaseTemplate,
  type ClientEmailSource,
  type ClientNote,
  type EmailIntakeDocument,
  type EmailIntakeMessage,
  type Engagement,
  type FtaEmail,
  type InsertBackup,
  type InsertChaseConfig,
  type InsertChaseTemplate,
  type InsertClientEmailSource,
  type InsertClientNote,
  type InsertEmailIntakeDocument,
  type InsertEmailIntakeMessage,
  type InsertEngagement,
  type InsertFtaEmail,
  type InsertPaymentChase,
  type InsertServiceInvoice,
  type InsertServiceInvoiceLine,
  type InsertSubscription,
  type PaymentChase,
  type PlanPriceRow,
  type ServiceInvoice,
  type ServiceInvoiceLine,
  type Subscription,
} from "@shared/schema";
import { db } from "../db";
import { and, desc, eq, gte, inArray, isNull, lt, not, or, sql, type SQL } from "drizzle-orm";
import { ComplianceStorage } from "./compliance";

/**
 * T-260: a pending email-intake document (e.g. held by the AI quota) older than this stops
 * blocking its hash, so a re-sent copy is processed again. Attachment bytes are never stored,
 * so only a re-send can retry it.
 */
export const EMAIL_INTAKE_PENDING_STALE_MS = 24 * 60 * 60 * 1000;

/** T-293: a pending document younger than this belongs to a live run and cannot be claimed. */
export const EMAIL_INTAKE_CLAIM_LEASE_MS = 15 * 60 * 1000;

const emailIntakeRetryable = (cutoff: Date): SQL =>
  // Both arms are always defined, so `or(...)` never returns undefined here.
  or(
    eq(emailIntakeDocuments.ocrStatus, "error"),
    and(eq(emailIntakeDocuments.ocrStatus, "pending"), lt(emailIntakeDocuments.createdAt, cutoff))
  )!;

export class FirmStorage extends ComplianceStorage {
  // ─── Email document intake (firm-internal pilot) ──────────────
  async createClientEmailSource(data: InsertClientEmailSource): Promise<ClientEmailSource> {
    const [row] = await db.insert(clientEmailSources).values(data).returning();
    return row;
  }

  async listClientEmailSourcesByFirm(firmId: string): Promise<ClientEmailSource[]> {
    return await db
      .select()
      .from(clientEmailSources)
      .where(eq(clientEmailSources.firmId, firmId))
      .orderBy(desc(clientEmailSources.createdAt));
  }

  async updateClientEmailSource(
    id: string,
    firmId: string,
    patch: Partial<Pick<ClientEmailSource, "status" | "label" | "requireDkimPass">>
  ): Promise<ClientEmailSource | undefined> {
    const [row] = await db
      .update(clientEmailSources)
      .set({ ...patch, updatedAt: new Date() })
      .where(and(eq(clientEmailSources.id, id), eq(clientEmailSources.firmId, firmId)))
      .returning();
    return row;
  }

  async deleteClientEmailSource(id: string, firmId: string): Promise<boolean> {
    const rows = await db
      .delete(clientEmailSources)
      .where(and(eq(clientEmailSources.id, id), eq(clientEmailSources.firmId, firmId)))
      .returning();
    return rows.length > 0;
  }

  async createEmailIntakeMessage(data: InsertEmailIntakeMessage): Promise<EmailIntakeMessage> {
    const [row] = await db.insert(emailIntakeMessages).values(data).returning();
    return row;
  }

  /** T-293: the company's existing message for a provider id (resume after a partial failure). */
  async getEmailIntakeMessageByProviderId(
    companyId: string,
    providerMessageId: string
  ): Promise<EmailIntakeMessage | undefined> {
    const [row] = await db
      .select()
      .from(emailIntakeMessages)
      .where(
        and(
          eq(emailIntakeMessages.companyId, companyId),
          eq(emailIntakeMessages.providerMessageId, providerMessageId)
        )
      )
      .limit(1);
    return row;
  }

  /** T-293: documents already stored for one message (company-scoped), keyed by content hash. */
  async listEmailIntakeDocumentsForMessage(
    messageId: string,
    companyId: string
  ): Promise<EmailIntakeDocument[]> {
    return await db
      .select()
      .from(emailIntakeDocuments)
      .where(
        and(
          eq(emailIntakeDocuments.messageId, messageId),
          eq(emailIntakeDocuments.companyId, companyId)
        )
      );
  }

  /**
   * Dedup keys for a company: hashes of documents that processed, were skipped or are still
   * pending. A document whose OCR failed (ocr_status 'error') or that has been pending for over
   * EMAIL_INTAKE_PENDING_STALE_MS does not block a new copy.
   */
  async getEmailIntakeHashesForCompany(companyId: string): Promise<string[]> {
    const cutoff = new Date(Date.now() - EMAIL_INTAKE_PENDING_STALE_MS);
    const rows = await db
      .select({ sha256: emailIntakeDocuments.sha256 })
      .from(emailIntakeDocuments)
      .where(and(eq(emailIntakeDocuments.companyId, companyId), not(emailIntakeRetryable(cutoff))));
    return rows.map((r: { sha256: string }) => r.sha256);
  }

  /** [sha256, row id] of the company's failed or stale-pending documents (retryable on re-send). */
  async getFailedEmailIntakeDocumentIds(companyId: string): Promise<Array<[string, string]>> {
    const cutoff = new Date(Date.now() - EMAIL_INTAKE_PENDING_STALE_MS);
    const rows = await db
      .select({ sha256: emailIntakeDocuments.sha256, id: emailIntakeDocuments.id })
      .from(emailIntakeDocuments)
      .where(and(eq(emailIntakeDocuments.companyId, companyId), emailIntakeRetryable(cutoff)));
    return rows.map((r: { sha256: string; id: string }) => [r.sha256, r.id]);
  }

  /**
   * Reset a failed or stale-pending document to pending and attach it to the new message
   * (company-scoped). created_at restarts so the new attempt gets its own 24h window.
   */
  async resetEmailIntakeDocumentForRetry(
    id: string,
    companyId: string,
    patch: Pick<EmailIntakeDocument, "messageId" | "filename" | "mimeType" | "byteSize" | "docKind">
  ): Promise<boolean> {
    const rows = await db
      .update(emailIntakeDocuments)
      .set({ ...patch, ocrStatus: "pending", receiptId: null, createdAt: new Date() })
      .where(
        and(
          eq(emailIntakeDocuments.id, id),
          eq(emailIntakeDocuments.companyId, companyId),
          emailIntakeRetryable(new Date(Date.now() - EMAIL_INTAKE_PENDING_STALE_MS))
        )
      )
      .returning({ id: emailIntakeDocuments.id });
    return rows.length > 0;
  }

  async createEmailIntakeDocument(data: InsertEmailIntakeDocument): Promise<EmailIntakeDocument> {
    const [row] = await db.insert(emailIntakeDocuments).values(data).returning();
    return row;
  }

  async listEmailIntakeMessagesByCompany(companyId: string): Promise<EmailIntakeMessage[]> {
    return await db
      .select()
      .from(emailIntakeMessages)
      .where(eq(emailIntakeMessages.companyId, companyId))
      .orderBy(desc(emailIntakeMessages.receivedAt));
  }

  async updateEmailIntakeDocument(
    id: string,
    patch: Partial<Pick<EmailIntakeDocument, "receiptId" | "ocrStatus">>
  ): Promise<void> {
    await db.update(emailIntakeDocuments).set(patch).where(eq(emailIntakeDocuments.id, id));
  }

  async updateEmailIntakeMessageStatus(
    id: string,
    companyId: string,
    status: string,
    error?: string | null
  ): Promise<void> {
    await db
      .update(emailIntakeMessages)
      .set({ status, error: error ?? null })
      .where(and(eq(emailIntakeMessages.id, id), eq(emailIntakeMessages.companyId, companyId)));
  }

  /**
   * T-293: atomically claim a document for processing. There is no in-flight ocr_status value, so
   * the claim is a lease on created_at: a row that failed (error) or has been pending longer than
   * the lease is reset to pending with a fresh created_at, and only the caller whose UPDATE
   * returns the row may run OCR/autopilot on it. A fresh pending row belongs to a live run.
   */
  async claimEmailIntakeDocument(id: string, companyId: string): Promise<boolean> {
    const lease = new Date(Date.now() - EMAIL_INTAKE_CLAIM_LEASE_MS);
    const rows = await db
      .update(emailIntakeDocuments)
      .set({ ocrStatus: "pending", createdAt: new Date() })
      .where(
        and(
          eq(emailIntakeDocuments.id, id),
          eq(emailIntakeDocuments.companyId, companyId),
          or(
            eq(emailIntakeDocuments.ocrStatus, "error"),
            and(
              eq(emailIntakeDocuments.ocrStatus, "pending"),
              lt(emailIntakeDocuments.createdAt, lease)
            )
          )
        )
      )
      .returning({ id: emailIntakeDocuments.id });
    return rows.length > 0;
  }

  // Client Notes (Admin)
  async getClientNotes(companyId: string): Promise<ClientNote[]> {
    return await db
      .select()
      .from(clientNotes)
      .where(eq(clientNotes.companyId, companyId))
      .orderBy(desc(clientNotes.createdAt));
  }

  async createClientNote(insertNote: InsertClientNote): Promise<ClientNote> {
    const [note] = await db.insert(clientNotes).values(insertNote).returning();
    return note;
  }

  async updateClientNote(id: string, data: Partial<InsertClientNote>): Promise<ClientNote> {
    const [note] = await db
      .update(clientNotes)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(clientNotes.id, id))
      .returning();
    return note;
  }

  async deleteClientNote(id: string): Promise<void> {
    await db.delete(clientNotes).where(eq(clientNotes.id, id));
  }

  // Client Engagements
  async getEngagements(): Promise<Engagement[]> {
    return await db.select().from(engagements).orderBy(desc(engagements.createdAt));
  }

  async getEngagementsByCompany(companyId: string): Promise<Engagement[]> {
    return await db
      .select()
      .from(engagements)
      .where(eq(engagements.companyId, companyId))
      .orderBy(desc(engagements.createdAt));
  }

  async getEngagement(id: string): Promise<Engagement | undefined> {
    const [engagement] = await db.select().from(engagements).where(eq(engagements.id, id));
    return engagement || undefined;
  }

  async createEngagement(insertEngagement: InsertEngagement): Promise<Engagement> {
    const [engagement] = await db.insert(engagements).values(insertEngagement).returning();
    return engagement;
  }

  async updateEngagement(id: string, data: Partial<InsertEngagement>): Promise<Engagement> {
    const [engagement] = await db
      .update(engagements)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(engagements.id, id))
      .returning();
    return engagement;
  }

  async deleteEngagement(id: string): Promise<void> {
    await db.delete(engagements).where(eq(engagements.id, id));
  }

  // Service Invoices (NR billing to clients)
  async getServiceInvoices(companyId?: string): Promise<ServiceInvoice[]> {
    if (companyId) {
      return await db
        .select()
        .from(serviceInvoices)
        .where(eq(serviceInvoices.companyId, companyId))
        .orderBy(desc(serviceInvoices.createdAt));
    }
    return await db.select().from(serviceInvoices).orderBy(desc(serviceInvoices.createdAt));
  }

  async getServiceInvoice(id: string): Promise<ServiceInvoice | undefined> {
    const [invoice] = await db.select().from(serviceInvoices).where(eq(serviceInvoices.id, id));
    return invoice || undefined;
  }

  async createServiceInvoice(insertInvoice: InsertServiceInvoice): Promise<ServiceInvoice> {
    const [invoice] = await db.insert(serviceInvoices).values(insertInvoice).returning();
    return invoice;
  }

  async updateServiceInvoice(
    id: string,
    data: Partial<InsertServiceInvoice>
  ): Promise<ServiceInvoice> {
    const [invoice] = await db
      .update(serviceInvoices)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(serviceInvoices.id, id))
      .returning();
    return invoice;
  }

  async deleteServiceInvoice(id: string): Promise<void> {
    await db.delete(serviceInvoices).where(eq(serviceInvoices.id, id));
  }

  // Service Invoice Lines
  async getServiceInvoiceLines(serviceInvoiceId: string): Promise<ServiceInvoiceLine[]> {
    return await db
      .select()
      .from(serviceInvoiceLines)
      .where(eq(serviceInvoiceLines.serviceInvoiceId, serviceInvoiceId));
  }

  async createServiceInvoiceLine(
    insertLine: InsertServiceInvoiceLine
  ): Promise<ServiceInvoiceLine> {
    const [line] = await db.insert(serviceInvoiceLines).values(insertLine).returning();
    return line;
  }

  async deleteServiceInvoiceLines(serviceInvoiceId: string): Promise<void> {
    await db
      .delete(serviceInvoiceLines)
      .where(eq(serviceInvoiceLines.serviceInvoiceId, serviceInvoiceId));
  }

  // FTA Emails
  async getFtaEmails(companyId: string): Promise<FtaEmail[]> {
    return await db
      .select()
      .from(ftaEmails)
      .where(eq(ftaEmails.companyId, companyId))
      .orderBy(desc(ftaEmails.receivedAt));
  }

  async createFtaEmail(insertEmail: InsertFtaEmail): Promise<FtaEmail> {
    const [email] = await db.insert(ftaEmails).values(insertEmail).returning();
    return email;
  }

  async updateFtaEmail(id: string, data: Partial<InsertFtaEmail>): Promise<FtaEmail> {
    const [email] = await db.update(ftaEmails).set(data).where(eq(ftaEmails.id, id)).returning();
    return email;
  }

  // A1: plan prices (append-only; see server/services/billing/plan-prices.ts, the only reader).
  async listPlanPrices(): Promise<PlanPriceRow[]> {
    return db
      .select()
      .from(planPrices)
      .orderBy(desc(planPrices.effectiveFrom), desc(planPrices.createdAt));
  }

  /** Append one price row; pass the transaction when an audit row must commit with it. */
  async insertPlanPrice(
    values: typeof planPrices.$inferInsert,
    executor: Pick<typeof db, "insert"> = db
  ): Promise<PlanPriceRow> {
    const [row] = await executor.insert(planPrices).values(values).returning();
    return row;
  }

  // Customer Subscriptions
  async getSubscription(companyId: string): Promise<Subscription | undefined> {
    const [subscription] = await db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.companyId, companyId));
    return subscription || undefined;
  }

  async getSubscriptionByStripeIds(
    subscriptionId: string,
    customerId: string,
    includeUnlinked = false
  ): Promise<Subscription | undefined> {
    const links = await db
      .select()
      .from(subscriptions)
      .where(
        and(
          includeUnlinked
            ? or(
                eq(subscriptions.stripeSubscriptionId, subscriptionId),
                isNull(subscriptions.stripeSubscriptionId)
              )
            : eq(subscriptions.stripeSubscriptionId, subscriptionId),
          eq(subscriptions.stripeCustomerId, customerId)
        )
      );
    return links.find((link) => link.stripeSubscriptionId === subscriptionId) ?? links[0];
  }

  async createSubscription(insertSubscription: InsertSubscription): Promise<Subscription> {
    const [subscription] = await db.insert(subscriptions).values(insertSubscription).returning();
    return subscription;
  }

  async updateSubscription(id: string, data: Partial<InsertSubscription>): Promise<Subscription> {
    const [subscription] = await db
      .update(subscriptions)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(subscriptions.id, id))
      .returning();
    return subscription;
  }

  async reconcileStripeSubscription<T>(
    subscription: Subscription,
    readChanges: (locked: Subscription) => Promise<{
      result: T;
      data?: Partial<InsertSubscription>;
    }>
  ): Promise<T | undefined> {
    const { id, stripeCustomerId } = subscription;
    if (!stripeCustomerId) return;

    return db.transaction(async (tx) => {
      // The subscription ID can change while we wait for checkout to link this row.
      const [locked] = await tx
        .select()
        .from(subscriptions)
        .where(and(eq(subscriptions.id, id), eq(subscriptions.stripeCustomerId, stripeCustomerId)))
        .for("update");
      if (!locked) return;

      const { data, result } = await readChanges(locked);
      if (data) {
        await tx
          .update(subscriptions)
          .set({ ...data, updatedAt: new Date() })
          .where(eq(subscriptions.id, id));
      }
      return result;
    });
  }

  // Backups
  async getBackupsByCompanyId(companyId: string): Promise<Backup[]> {
    return await db
      .select()
      .from(backups)
      .where(eq(backups.companyId, companyId))
      .orderBy(desc(backups.createdAt));
  }

  async getBackup(id: string): Promise<Backup | undefined> {
    const [backup] = await db.select().from(backups).where(eq(backups.id, id));
    return backup || undefined;
  }

  async createBackup(insertBackup: InsertBackup): Promise<Backup> {
    const [backup] = await db.insert(backups).values(insertBackup).returning();
    return backup;
  }

  async updateBackup(id: string, data: Partial<InsertBackup>): Promise<Backup> {
    const [backup] = await db.update(backups).set(data).where(eq(backups.id, id)).returning();
    return backup;
  }

  async deleteBackup(id: string): Promise<void> {
    await db.delete(backups).where(eq(backups.id, id));
  }

  // ─── Payment Chasing (Phase 4) ─────────────────────────────────────────────

  async createPaymentChase(data: InsertPaymentChase): Promise<PaymentChase> {
    const [row] = await db.insert(paymentChases).values(data).returning();
    return row;
  }

  async getPaymentChasesByCompanyId(
    companyId: string,
    opts: { invoiceId?: string; sinceDays?: number } = {}
  ): Promise<PaymentChase[]> {
    const conds = [eq(paymentChases.companyId, companyId)];
    if (opts.invoiceId) conds.push(eq(paymentChases.invoiceId, opts.invoiceId));
    if (opts.sinceDays && opts.sinceDays > 0) {
      const cutoff = new Date(Date.now() - opts.sinceDays * 86_400_000);
      conds.push(gte(paymentChases.sentAt, cutoff));
    }
    return await db
      .select()
      .from(paymentChases)
      .where(and(...conds))
      .orderBy(desc(paymentChases.sentAt));
  }

  async getPaymentChasesByInvoiceId(invoiceId: string): Promise<PaymentChase[]> {
    return await db
      .select()
      .from(paymentChases)
      .where(eq(paymentChases.invoiceId, invoiceId))
      .orderBy(desc(paymentChases.sentAt));
  }

  async tryClaimChaseSlot(
    invoiceId: string,
    level: number,
    now: Date,
    minSecondsBetween: number,
    expectedLastChasedAt?: Date | null
  ): Promise<boolean> {
    const cutoff = new Date(now.getTime() - Math.max(0, minSecondsBetween) * 1000);
    const conds = [
      eq(invoices.id, invoiceId),
      or(isNull(invoices.lastChasedAt), lt(invoices.lastChasedAt, cutoff)),
    ];
    // Compare-and-set (IS NOT DISTINCT FROM semantics): the claim only wins if last_chased_at is
    // still the value the caller read, so two runs that read the same row cannot both claim it.
    if (expectedLastChasedAt !== undefined) {
      conds.push(
        expectedLastChasedAt === null
          ? isNull(invoices.lastChasedAt)
          : eq(invoices.lastChasedAt, expectedLastChasedAt)
      );
    }
    const claimed = await db
      .update(invoices)
      .set({ chaseLevel: level, lastChasedAt: now })
      .where(and(...conds))
      .returning({ id: invoices.id });
    return claimed.length > 0;
  }

  /** True when a payment_chases row of this company already carries meta.outboxId = outboxId. */
  async chaseExistsForOutbox(companyId: string, outboxId: string): Promise<boolean> {
    const escaped = outboxId.replace(/[\\%_]/g, "\\$&");
    const [row] = await db
      .select({ id: paymentChases.id })
      .from(paymentChases)
      .where(
        and(
          eq(paymentChases.companyId, companyId),
          sql`${paymentChases.meta} LIKE ${`%"outboxId":"${escaped}"%`}`
        )
      )
      .limit(1);
    return !!row;
  }

  async getChaseOutboxStatuses(
    companyId: string,
    outboxIds: string[]
  ): Promise<Map<string, string>> {
    if (outboxIds.length === 0) return new Map();
    const rows = await db
      .select({ id: emailOutbox.id, status: emailOutbox.status })
      .from(emailOutbox)
      .where(and(eq(emailOutbox.companyId, companyId), inArray(emailOutbox.id, outboxIds)));
    return new Map(rows.map((r) => [r.id, r.status]));
  }

  async setInvoiceDoNotChase(invoiceId: string, value: boolean): Promise<void> {
    await db.update(invoices).set({ doNotChase: value }).where(eq(invoices.id, invoiceId));
  }

  async getChaseTemplatesForCompany(companyId: string): Promise<ChaseTemplate[]> {
    return await db
      .select()
      .from(chaseTemplates)
      .where(or(eq(chaseTemplates.companyId, companyId), isNull(chaseTemplates.companyId)))
      .orderBy(chaseTemplates.level, chaseTemplates.language);
  }

  async getChaseTemplate(
    level: number,
    language: string,
    companyId: string | null
  ): Promise<ChaseTemplate | undefined> {
    // Prefer company override, fall back to system default.
    if (companyId) {
      const [override] = await db
        .select()
        .from(chaseTemplates)
        .where(
          and(
            eq(chaseTemplates.companyId, companyId),
            eq(chaseTemplates.level, level),
            eq(chaseTemplates.language, language)
          )
        )
        .limit(1);
      if (override) return override;
    }
    const [system] = await db
      .select()
      .from(chaseTemplates)
      .where(
        and(
          isNull(chaseTemplates.companyId),
          eq(chaseTemplates.level, level),
          eq(chaseTemplates.language, language)
        )
      )
      .limit(1);
    return system || undefined;
  }

  async createChaseTemplate(data: InsertChaseTemplate): Promise<ChaseTemplate> {
    const [row] = await db.insert(chaseTemplates).values(data).returning();
    return row;
  }

  async updateChaseTemplate(
    id: string,
    companyId: string,
    data: Partial<InsertChaseTemplate>
  ): Promise<ChaseTemplate | undefined> {
    // Scoped by companyId to prevent cross-tenant edits and keep system
    // defaults (company_id IS NULL) immutable from the customer-facing API.
    const [row] = await db
      .update(chaseTemplates)
      .set({ ...data, updatedAt: new Date() })
      .where(and(eq(chaseTemplates.id, id), eq(chaseTemplates.companyId, companyId)))
      .returning();
    return row || undefined;
  }

  async deleteChaseTemplate(id: string, companyId: string): Promise<boolean> {
    const rows = await db
      .delete(chaseTemplates)
      .where(and(eq(chaseTemplates.id, id), eq(chaseTemplates.companyId, companyId)))
      .returning({ id: chaseTemplates.id });
    return rows.length > 0;
  }

  async getChaseConfig(companyId: string): Promise<ChaseConfig | undefined> {
    const [row] = await db
      .select()
      .from(chaseConfigs)
      .where(eq(chaseConfigs.companyId, companyId))
      .limit(1);
    return row || undefined;
  }

  async upsertChaseConfig(
    companyId: string,
    data: Partial<InsertChaseConfig>
  ): Promise<ChaseConfig> {
    const existing = await this.getChaseConfig(companyId);
    if (existing) {
      const [row] = await db
        .update(chaseConfigs)
        .set({ ...data, updatedAt: new Date() })
        .where(eq(chaseConfigs.companyId, companyId))
        .returning();
      return row;
    }
    const [row] = await db
      .insert(chaseConfigs)
      .values({ companyId, ...data } as InsertChaseConfig)
      .returning();
    return row;
  }
}
