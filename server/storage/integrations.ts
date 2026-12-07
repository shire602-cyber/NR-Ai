// DatabaseStorage part: Waitlist, integration syncs, WhatsApp, API keys, webhooks, push, Stripe events, document versions, invoice templates.
// Domain classes are chained with `extends` and composed into DatabaseStorage in
// server/storage.ts (R20-09); import `storage` from "./storage", not these classes.

import { sheetIdFromUrl } from "../integrations/sheet-id";
import { firmGrantOutOfForce } from "../services/firm/link-window";
import {
  apiKeys,
  companyUsers,
  documentVersions,
  integrationSyncs,
  invoiceTemplates,
  notificationPreferences,
  pushSubscriptions,
  stripeEvents,
  waitlist,
  webhookDeliveries,
  webhookEndpoints,
  whatsappConfigs,
  whatsappMessages,
  type ApiKey,
  type DocumentVersion,
  type InsertApiKey,
  type InsertDocumentVersion,
  type InsertIntegrationSync,
  type InsertInvoiceTemplate,
  type InsertNotificationPreferences,
  type InsertPushSubscription,
  type InsertWaitlist,
  type InsertWebhookDelivery,
  type InsertWebhookEndpoint,
  type InsertWhatsappConfig,
  type InsertWhatsappMessage,
  type IntegrationSync,
  type InvoiceTemplate,
  type NotificationPreferences,
  type PushSubscription,
  type StripeEvent,
  type Waitlist,
  type WebhookDelivery,
  type WebhookEndpoint,
  type WhatsappConfig,
  type WhatsappMessage,
} from "@shared/schema";
import { db, type AppDatabase } from "../db";
import { and, desc, eq, like, or, sql } from "drizzle-orm";
import { ContactStorage } from "./contacts";

export class IntegrationStorage extends ContactStorage {
  // Waitlist
  async createWaitlistEntry(insertEntry: InsertWaitlist): Promise<Waitlist> {
    const [entry] = await db.insert(waitlist).values(insertEntry).returning();
    return entry;
  }

  async getWaitlistByEmail(email: string): Promise<Waitlist | undefined> {
    const [entry] = await db.select().from(waitlist).where(eq(waitlist.email, email));
    return entry || undefined;
  }

  // Integration Syncs
  async createIntegrationSync(
    insertSync: InsertIntegrationSync,
    exec: Pick<AppDatabase, "insert"> = db
  ): Promise<IntegrationSync> {
    const [sync] = await exec.insert(integrationSyncs).values(insertSync).returning();
    return sync;
  }

  async getIntegrationSyncsByCompanyId(companyId: string): Promise<IntegrationSync[]> {
    return await db
      .select()
      .from(integrationSyncs)
      .where(eq(integrationSyncs.companyId, companyId))
      .orderBy(desc(integrationSyncs.syncedAt));
  }

  async getIntegrationSyncsByType(
    companyId: string,
    integrationType: string
  ): Promise<IntegrationSync[]> {
    return await db
      .select()
      .from(integrationSyncs)
      .where(
        and(
          eq(integrationSyncs.companyId, companyId),
          eq(integrationSyncs.integrationType, integrationType)
        )
      )
      .orderBy(desc(integrationSyncs.syncedAt));
  }

  /**
   * Companies whose sync history recorded this Sheets id (T-381). Exports store `external_id`;
   * older imports stored only the URL, whose id is read with the same first-match rule the import
   * route uses and compared by equality. The LIKE is only a prefilter.
   */
  async getSpreadsheetOwnerCompanyIds(
    spreadsheetId: string,
    exec: Pick<AppDatabase, "select"> = db
  ): Promise<string[]> {
    const rows = await exec
      .select({
        companyId: integrationSyncs.companyId,
        externalId: integrationSyncs.externalId,
        externalUrl: integrationSyncs.externalUrl,
      })
      .from(integrationSyncs)
      .where(
        and(
          eq(integrationSyncs.integrationType, "google_sheets"),
          or(
            eq(integrationSyncs.externalId, spreadsheetId),
            like(integrationSyncs.externalUrl, `%${spreadsheetId}%`)
          )
        )
      );
    const owners = new Set<string>();
    for (const row of rows) {
      const recorded = row.externalId ?? (row.externalUrl ? sheetIdFromUrl(row.externalUrl) : null);
      if (recorded === spreadsheetId) owners.add(row.companyId);
    }
    return [...owners];
  }

  // WhatsApp Configuration
  async getWhatsappConfig(companyId: string): Promise<WhatsappConfig | undefined> {
    const [config] = await db
      .select()
      .from(whatsappConfigs)
      .where(eq(whatsappConfigs.companyId, companyId));
    return config || undefined;
  }

  async getWhatsappConfigByPhoneNumberId(
    phoneNumberId: string
  ): Promise<WhatsappConfig | undefined> {
    const [config] = await db
      .select()
      .from(whatsappConfigs)
      .where(eq(whatsappConfigs.phoneNumberId, phoneNumberId));
    return config || undefined;
  }

  async createWhatsappConfig(insertConfig: InsertWhatsappConfig): Promise<WhatsappConfig> {
    const [config] = await db.insert(whatsappConfigs).values(insertConfig).returning();
    return config;
  }

  async updateWhatsappConfig(
    id: string,
    data: Partial<InsertWhatsappConfig>
  ): Promise<WhatsappConfig> {
    const [config] = await db
      .update(whatsappConfigs)
      .set(data)
      .where(eq(whatsappConfigs.id, id))
      .returning();
    if (!config) {
      throw new Error("WhatsApp configuration not found");
    }
    return config;
  }

  // WhatsApp Messages
  async createWhatsappMessage(insertMessage: InsertWhatsappMessage): Promise<WhatsappMessage> {
    const [message] = await db.insert(whatsappMessages).values(insertMessage).returning();
    return message;
  }

  async getWhatsappMessagesByCompanyId(companyId: string): Promise<WhatsappMessage[]> {
    return await db
      .select()
      .from(whatsappMessages)
      .where(eq(whatsappMessages.companyId, companyId))
      .orderBy(desc(whatsappMessages.createdAt));
  }

  async getWhatsappMessage(id: string): Promise<WhatsappMessage | undefined> {
    const [message] = await db.select().from(whatsappMessages).where(eq(whatsappMessages.id, id));
    return message || undefined;
  }

  async updateWhatsappMessage(
    id: string,
    data: Partial<InsertWhatsappMessage>
  ): Promise<WhatsappMessage> {
    const [message] = await db
      .update(whatsappMessages)
      .set(data)
      .where(eq(whatsappMessages.id, id))
      .returning();
    if (!message) {
      throw new Error("WhatsApp message not found");
    }
    return message;
  }

  // API keys
  async getApiKeysByCompanyId(companyId: string): Promise<ApiKey[]> {
    return await db
      .select()
      .from(apiKeys)
      .where(eq(apiKeys.companyId, companyId))
      .orderBy(desc(apiKeys.createdAt));
  }

  async createApiKey(data: InsertApiKey): Promise<ApiKey> {
    const [key] = await db.insert(apiKeys).values(data).returning();
    return key;
  }

  async updateApiKey(id: string, data: Partial<InsertApiKey>): Promise<ApiKey | undefined> {
    const [key] = await db.update(apiKeys).set(data).where(eq(apiKeys.id, id)).returning();
    return key;
  }

  async deleteApiKey(id: string): Promise<void> {
    await db.delete(apiKeys).where(eq(apiKeys.id, id));
  }

  // Webhook endpoints + deliveries
  async getWebhookEndpointsByCompanyId(companyId: string): Promise<WebhookEndpoint[]> {
    return await db
      .select()
      .from(webhookEndpoints)
      .where(eq(webhookEndpoints.companyId, companyId))
      .orderBy(desc(webhookEndpoints.createdAt));
  }

  async getWebhookEndpoint(id: string): Promise<WebhookEndpoint | undefined> {
    const [endpoint] = await db
      .select()
      .from(webhookEndpoints)
      .where(eq(webhookEndpoints.id, id))
      .limit(1);
    return endpoint;
  }

  async getActiveWebhookEndpointsForEvent(
    companyId: string,
    event: string
  ): Promise<WebhookEndpoint[]> {
    const all = await db
      .select()
      .from(webhookEndpoints)
      .where(and(eq(webhookEndpoints.companyId, companyId), eq(webhookEndpoints.isActive, true)));
    return all.filter((endpoint: WebhookEndpoint) => {
      const events = endpoint.events.split(",").map((e: string) => e.trim());
      return events.includes("*") || events.includes(event);
    });
  }

  async createWebhookEndpoint(data: InsertWebhookEndpoint): Promise<WebhookEndpoint> {
    const [endpoint] = await db.insert(webhookEndpoints).values(data).returning();
    return endpoint;
  }

  async updateWebhookEndpoint(
    id: string,
    data: Partial<InsertWebhookEndpoint>
  ): Promise<WebhookEndpoint | undefined> {
    const [endpoint] = await db
      .update(webhookEndpoints)
      .set(data)
      .where(eq(webhookEndpoints.id, id))
      .returning();
    return endpoint;
  }

  async incrementWebhookFailureCount(id: string): Promise<void> {
    await db
      .update(webhookEndpoints)
      .set({ failureCount: sql`${webhookEndpoints.failureCount} + 1` })
      .where(eq(webhookEndpoints.id, id));
  }

  async deleteWebhookEndpoint(id: string): Promise<void> {
    await db.delete(webhookEndpoints).where(eq(webhookEndpoints.id, id));
  }

  async createWebhookDelivery(data: InsertWebhookDelivery): Promise<WebhookDelivery> {
    const [delivery] = await db.insert(webhookDeliveries).values(data).returning();
    return delivery;
  }

  async getWebhookDeliveriesByEndpointId(
    endpointId: string,
    limit = 50
  ): Promise<WebhookDelivery[]> {
    return await db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.webhookEndpointId, endpointId))
      .orderBy(desc(webhookDeliveries.createdAt))
      .limit(limit);
  }

  // Push subscriptions + notification preferences
  // W4-D (R16-11): one row per (user, endpoint); re-subscribing refreshes the keys.
  async createPushSubscription(data: InsertPushSubscription): Promise<PushSubscription> {
    const [sub] = await db
      .insert(pushSubscriptions)
      .values(data)
      .onConflictDoUpdate({
        target: [pushSubscriptions.userId, pushSubscriptions.endpoint],
        set: { p256dhKey: data.p256dhKey, authKey: data.authKey, isActive: true },
      })
      .returning();
    return sub;
  }

  async getPushSubscriptionsByUserId(userId: string): Promise<PushSubscription[]> {
    return await db
      .select()
      .from(pushSubscriptions)
      .where(and(eq(pushSubscriptions.userId, userId), eq(pushSubscriptions.isActive, true)));
  }

  /** W4-D (R16-11): always scoped to the owning user. */
  async deactivatePushSubscription(id: string, userId: string): Promise<void> {
    await db
      .update(pushSubscriptions)
      .set({ isActive: false })
      .where(and(eq(pushSubscriptions.id, id), eq(pushSubscriptions.userId, userId)));
  }

  /** W4-D (R16-11): unsubscribe by endpoint, only the caller's own subscription. */
  async deactivatePushSubscriptionByEndpoint(userId: string, endpoint: string): Promise<number> {
    const rows = await db
      .update(pushSubscriptions)
      .set({ isActive: false })
      .where(and(eq(pushSubscriptions.userId, userId), eq(pushSubscriptions.endpoint, endpoint)))
      .returning({ id: pushSubscriptions.id });
    return rows.length;
  }

  async getNotificationPreferences(userId: string): Promise<NotificationPreferences | undefined> {
    const [prefs] = await db
      .select()
      .from(notificationPreferences)
      .where(eq(notificationPreferences.userId, userId))
      .limit(1);
    return prefs;
  }

  async upsertNotificationPreferences(
    userId: string,
    data: Partial<InsertNotificationPreferences>
  ): Promise<NotificationPreferences> {
    const { userId: _ignored, ...patch } = data as Record<string, unknown>;
    const [prefs] = await db
      .insert(notificationPreferences)
      .values({ userId, ...patch })
      .onConflictDoUpdate({
        target: notificationPreferences.userId,
        set: { ...patch, updatedAt: new Date() },
      })
      .returning();
    return prefs;
  }

  async getUserCountByCompanyId(companyId: string): Promise<number> {
    const [row] = await db
      .select({ count: sql<number>`count(*)` })
      .from(companyUsers)
      .where(and(eq(companyUsers.companyId, companyId), sql`not ${firmGrantOutOfForce()}`));
    return Number(row?.count ?? 0);
  }

  // Stripe webhook event ledger (idempotency)
  async getStripeEvent(id: string): Promise<StripeEvent | undefined> {
    const [event] = await db.select().from(stripeEvents).where(eq(stripeEvents.id, id)).limit(1);
    return event;
  }

  /**
   * Claim a Stripe event for dispatch (T-653). The row is inserted as 'processing' with
   * processed_at as the lease token.
   *  - claimed: this delivery owns the event; `lease` is the token to pass to complete/release.
   *  - processed: an earlier delivery finished it; never dispatch again.
   *  - busy: another delivery holds a fresh lease; the caller answers 409 so Stripe retries later.
   * A 'processing' row whose lease is older than `leaseMs` is taken over with a compare-and-set on
   * the exact old token, so two racing redeliveries cannot both win.
   */
  async claimStripeEvent(
    id: string,
    type: string,
    leaseMs: number
  ): Promise<
    { outcome: "claimed"; lease: string } | { outcome: "processed" } | { outcome: "busy" }
  > {
    const inserted = await db.execute(
      sql`INSERT INTO stripe_events (id, type, status, processed_at)
          VALUES (${id}, ${type}, 'processing', now())
          ON CONFLICT (id) DO NOTHING
          RETURNING processed_at::text AS token`
    );
    const fresh = (inserted.rows as { token: string }[])[0];
    if (fresh) return { outcome: "claimed", lease: fresh.token };

    const existing = await db.execute(
      sql`SELECT status, processed_at::text AS token,
                 (processed_at < now() - (${leaseMs}::int * interval '1 millisecond')) AS stale
            FROM stripe_events WHERE id = ${id}`
    );
    const row = (existing.rows as { status: string; token: string | null; stale: boolean }[])[0];
    // Released between the insert and the read: take it on the next delivery.
    if (!row) return { outcome: "busy" };
    if (row.status === "processed") return { outcome: "processed" };
    // A NULL lease is never treated as stale (processed_at is NOT NULL; belt and braces).
    if (!row.token || !row.stale) return { outcome: "busy" };

    const taken = await db.execute(
      sql`UPDATE stripe_events SET processed_at = now()
           WHERE id = ${id} AND status = 'processing' AND processed_at = ${row.token}::timestamp
           RETURNING processed_at::text AS token`
    );
    const won = (taken.rows as { token: string }[])[0];
    return won ? { outcome: "claimed", lease: won.token } : { outcome: "busy" };
  }

  /** Mark a claimed event processed; false when the lease was taken over meanwhile. */
  async completeStripeEvent(id: string, lease: string): Promise<boolean> {
    const res = await db.execute(
      sql`UPDATE stripe_events SET status = 'processed', processed_at = now()
           WHERE id = ${id} AND status = 'processing' AND processed_at = ${lease}::timestamp
           RETURNING id`
    );
    return res.rows.length > 0;
  }

  /** Release a claim whose processing failed so the retry is processed; only the lease holder may. */
  async releaseStripeEvent(id: string, lease: string): Promise<void> {
    await db.execute(
      sql`DELETE FROM stripe_events
           WHERE id = ${id} AND status = 'processing' AND processed_at = ${lease}::timestamp`
    );
  }

  // Document versions
  async getDocumentVersions(
    companyId: string,
    documentType: string,
    documentId: string,
    options: { version?: number; limit?: number } = {}
  ): Promise<DocumentVersion[]> {
    const query = db
      .select()
      .from(documentVersions)
      .where(
        and(
          eq(documentVersions.companyId, companyId),
          eq(documentVersions.documentType, documentType),
          eq(documentVersions.documentId, documentId),
          options.version === undefined ? undefined : eq(documentVersions.version, options.version)
        )
      )
      .orderBy(desc(documentVersions.version));
    return options.limit === undefined ? query : query.limit(options.limit);
  }

  async getDocumentVersionCount(
    companyId: string,
    documentType: string,
    documentId: string
  ): Promise<number> {
    const [row] = await db
      .select({ count: sql<number>`count(*)` })
      .from(documentVersions)
      .where(
        and(
          eq(documentVersions.companyId, companyId),
          eq(documentVersions.documentType, documentType),
          eq(documentVersions.documentId, documentId)
        )
      );
    return Number(row?.count ?? 0);
  }

  async createDocumentVersion(data: InsertDocumentVersion): Promise<DocumentVersion> {
    const [version] = await db.insert(documentVersions).values(data).returning();
    return version;
  }

  // Invoice templates
  async getInvoiceTemplatesByCompanyId(companyId: string): Promise<InvoiceTemplate[]> {
    return await db
      .select()
      .from(invoiceTemplates)
      .where(eq(invoiceTemplates.companyId, companyId))
      .orderBy(desc(invoiceTemplates.isDefault), invoiceTemplates.name);
  }

  async getInvoiceTemplate(id: string): Promise<InvoiceTemplate | undefined> {
    const [template] = await db
      .select()
      .from(invoiceTemplates)
      .where(eq(invoiceTemplates.id, id))
      .limit(1);
    return template;
  }

  async createInvoiceTemplate(data: InsertInvoiceTemplate): Promise<InvoiceTemplate> {
    const [template] = await db.insert(invoiceTemplates).values(data).returning();
    return template;
  }

  async updateInvoiceTemplate(
    id: string,
    data: Partial<InsertInvoiceTemplate>
  ): Promise<InvoiceTemplate | undefined> {
    const [template] = await db
      .update(invoiceTemplates)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(invoiceTemplates.id, id))
      .returning();
    return template;
  }

  async deleteInvoiceTemplate(id: string): Promise<void> {
    await db.delete(invoiceTemplates).where(eq(invoiceTemplates.id, id));
  }
}
