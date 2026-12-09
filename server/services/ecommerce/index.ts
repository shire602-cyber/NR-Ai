/**
 * E-commerce integrations (W5-B, R19-03, R19-08, R19-14).
 *
 * Real adapters to the external boundary — nothing is "simulated":
 *   shopify         merchant Admin API token; orders -> draft invoices, refunds -> draft credit notes
 *   stripe_payouts  merchant secret/restricted key; balance transactions -> bank-style lines
 *
 * A connection is stored only after the platform accepted the credentials
 * (connection_status = connected). Credentials are encrypted with the secret
 * vault. Sync on a connection that is not connected, or when the platform
 * cannot be reached, answers 503 and records sync_status = failed; success is
 * recorded only after the import finished.
 */
import { and, eq, isNull, sql } from "drizzle-orm";
import { db, pool } from "../../db";
import {
  ecommerceIntegrations,
  ecommerceTransactions,
  invoices,
  type EcommerceIntegration,
} from "../../../shared/schema";
import { DomainError } from "../../errors";
import { decryptSecret, encryptSecret } from "../secret-vault";
import { createLogger } from "../../config/logger";
import type { Queryable } from "../connectors/pq";
import { PlatformUnreachableError } from "./http";
import { PlatformAuthError, PlatformError, type AdapterContext, type SyncCounts } from "./types";
import { normaliseShopDomain, syncShopify, verifyShopify } from "./shopify";
import { syncStripePayouts, verifyStripeKey, withoutStripeCursors } from "./stripe-payouts";

export { setEcommerceHttpClient } from "./http";

const log = createLogger("ecommerce");

export const ECOMMERCE_PLATFORMS = ["shopify", "stripe_payouts"] as const;
export type EcommercePlatform = (typeof ECOMMERCE_PLATFORMS)[number];

export interface ConnectInput {
  platform: EcommercePlatform;
  shopDomain?: string | null;
  accessToken?: string | null;
  apiKey?: string | null;
}

function mapPlatformError(err: unknown): never {
  if (err instanceof PlatformAuthError) {
    throw new DomainError("INVALID_CREDENTIALS", 400, undefined, err.message);
  }
  if (err instanceof PlatformUnreachableError) {
    throw new DomainError(
      "PLATFORM_UNREACHABLE",
      503,
      undefined,
      "The platform could not be reached from this server. Nothing was connected or synced."
    );
  }
  if (err instanceof PlatformError) {
    throw new DomainError("PLATFORM_ERROR", 502, undefined, err.message);
  }
  throw err;
}

/** Same plaintext credential? A vault re-encrypt changes the ciphertext (random IV) but not the key. */
function samePlaintext(a: string | null, b: string | null): boolean {
  try {
    return decryptSecret(a) === decryptSecret(b);
  } catch {
    return false;
  }
}

/**
 * Write a sync's final state only while the credential is still the one this sync ran
 * with: a reconnect with a new key mid-sync reset the row (status, lastSyncAt), and this
 * run's outcome belongs to the old account. The guard is on the ciphertext, which a vault
 * re-encrypt changes without changing the key, so when it matches nothing the current row
 * is re-read and, if the decrypted key is unchanged, the write is retried against the
 * current ciphertext (company-scoped). Never leaves 'syncing' behind on a re-encrypt.
 */
async function finishSync(
  integration: EcommerceIntegration,
  set: Partial<typeof ecommerceIntegrations.$inferInsert>
): Promise<void> {
  let expected = integration.apiKey;
  for (let attempt = 0; attempt < 5; attempt++) {
    const guard =
      expected === null
        ? isNull(ecommerceIntegrations.apiKey)
        : eq(ecommerceIntegrations.apiKey, expected);
    const updated = await db
      .update(ecommerceIntegrations)
      .set(set)
      .where(
        and(
          eq(ecommerceIntegrations.id, integration.id),
          eq(ecommerceIntegrations.companyId, integration.companyId),
          guard
        )
      )
      .returning({ id: ecommerceIntegrations.id });
    if (updated.length) return;
    const [current] = await db
      .select({ apiKey: ecommerceIntegrations.apiKey })
      .from(ecommerceIntegrations)
      .where(
        and(
          eq(ecommerceIntegrations.id, integration.id),
          eq(ecommerceIntegrations.companyId, integration.companyId)
        )
      );
    // Row gone, or reconnected with a different key: leave the newer state alone.
    if (!current || !samePlaintext(current.apiKey, integration.apiKey)) return;
    expected = current.apiKey;
  }
}

/** Verify credentials with the platform, then store an encrypted, connected integration. */
export async function connectIntegration(
  companyId: string,
  input: ConnectInput
): Promise<EcommerceIntegration> {
  let shopDomain: string | null = null;
  let accountName: string;
  try {
    if (input.platform === "shopify") {
      shopDomain = normaliseShopDomain(input.shopDomain ?? "");
      if (!shopDomain) {
        throw new DomainError(
          "INVALID_SHOP_DOMAIN",
          400,
          { fields: { shopDomain: ["Use your-store.myshopify.com"] } },
          "Enter the shop's myshopify.com domain"
        );
      }
      if (!input.accessToken) {
        throw new DomainError("ACCESS_TOKEN_REQUIRED", 400, {
          fields: { accessToken: ["Required"] },
        });
      }
      accountName = (await verifyShopify(shopDomain, input.accessToken)).name;
    } else {
      if (!input.apiKey) {
        throw new DomainError("API_KEY_REQUIRED", 400, { fields: { apiKey: ["Required"] } });
      }
      accountName = (await verifyStripeKey(input.apiKey)).name;
    }
  } catch (err) {
    if (err instanceof DomainError) throw err;
    mapPlatformError(err);
  }

  const values = {
    companyId,
    platform: input.platform,
    isActive: true,
    shopDomain,
    accessToken: encryptSecret(input.platform === "shopify" ? input.accessToken : null),
    apiKey: encryptSecret(input.platform === "stripe_payouts" ? input.apiKey : null),
    syncStatus: "never",
    syncError: null,
    connectionStatus: "connected",
    verifiedAt: new Date(),
    externalAccountName: accountName!,
    updatedAt: new Date(),
  };
  // One connection per platform (and shop) per company: reconnecting replaces the credentials.
  const [existing] = await db
    .select()
    .from(ecommerceIntegrations)
    .where(
      and(
        eq(ecommerceIntegrations.companyId, companyId),
        eq(ecommerceIntegrations.platform, input.platform),
        shopDomain ? eq(ecommerceIntegrations.shopDomain, shopDomain) : sql`true`
      )
    );
  if (existing) {
    // After a vault key rotation the old ciphertext may be unreadable: a reconnect is
    // the recovery path, so an unreadable old key counts as changed.
    let keyChanged = true;
    try {
      keyChanged = decryptSecret(existing.apiKey) !== (input.apiKey ?? null);
    } catch {
      keyChanged = true;
    }
    const [row] = await db
      .update(ecommerceIntegrations)
      .set({
        ...values,
        // T-747: a different Stripe key may be another account or mode. Its saved
        // cursors would be rejected, and the old lastSyncAt would make the new
        // account import only from the old watermark, so start over (importing is
        // idempotent by balance-transaction id, so a rescan is safe). The same key
        // re-entered keeps its position.
        ...(input.platform === "stripe_payouts" && keyChanged
          ? { settings: withoutStripeCursors(existing.settings), lastSyncAt: null }
          : {}),
      })
      .where(eq(ecommerceIntegrations.id, existing.id))
      .returning();
    return row;
  }
  const [row] = await db.insert(ecommerceIntegrations).values(values).returning();
  return row;
}

function makeContext(
  integration: EcommerceIntegration,
  actorUserId: string | null
): AdapterContext {
  const companyId = integration.companyId;
  return {
    companyId,
    actorUserId,
    integration,
    credentials: {
      accessToken: decryptSecret(integration.accessToken),
      apiKey: decryptSecret(integration.apiKey),
    },
    async heartbeat() {
      await pool.query(
        `UPDATE ecommerce_integrations SET updated_at = now() WHERE id = $1 AND sync_status = 'syncing'`,
        [integration.id]
      );
    },
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const out = await fn(client as unknown as Queryable);
        await client.query("COMMIT");
        return out;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
    async recordTransaction(input, tx) {
      if (tx) {
        const res = await tx.query(
          `INSERT INTO ecommerce_transactions
             (company_id, integration_id, platform, external_id, transaction_type, amount, currency,
              customer_name, customer_email, description, status, platform_fees, net_amount,
              transaction_date, metadata)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
           ON CONFLICT DO NOTHING RETURNING id`,
          [
            companyId,
            integration.id,
            integration.platform,
            input.externalId,
            input.transactionType,
            Number(input.amount),
            input.currency.toUpperCase(),
            input.customerName ?? null,
            input.customerEmail ?? null,
            input.description ?? null,
            input.status,
            input.platformFees == null ? null : Number(input.platformFees),
            input.netAmount == null ? null : Number(input.netAmount),
            new Date(input.transactionDate),
            input.metadata ? JSON.stringify(input.metadata) : null,
          ]
        );
        return (res.rows[0] as { id: string } | undefined)?.id ?? null;
      }
      const rows = await db
        .insert(ecommerceTransactions)
        .values({
          companyId,
          integrationId: integration.id,
          platform: integration.platform,
          externalId: input.externalId,
          transactionType: input.transactionType,
          amount: Number(input.amount),
          currency: input.currency.toUpperCase(),
          customerName: input.customerName ?? null,
          customerEmail: input.customerEmail ?? null,
          description: input.description ?? null,
          status: input.status,
          platformFees: input.platformFees == null ? null : Number(input.platformFees),
          netAmount: input.netAmount == null ? null : Number(input.netAmount),
          transactionDate: new Date(input.transactionDate),
          metadata: input.metadata ? JSON.stringify(input.metadata) : null,
        })
        .onConflictDoNothing()
        .returning({ id: ecommerceTransactions.id });
      return rows[0]?.id ?? null;
    },
    async linkDocument(externalId, invoiceId, status) {
      await db
        .update(ecommerceTransactions)
        .set({ invoiceId, ...(status ? { status } : {}) })
        .where(
          and(
            eq(ecommerceTransactions.integrationId, integration.id),
            eq(ecommerceTransactions.externalId, externalId)
          )
        );
    },
    async linkBankTransaction(externalId, bankTransactionId, tx) {
      if (tx) {
        await tx.query(
          `UPDATE ecommerce_transactions SET bank_transaction_id = $1
            WHERE integration_id = $2 AND external_id = $3`,
          [bankTransactionId, integration.id, externalId]
        );
        return;
      }
      await db
        .update(ecommerceTransactions)
        .set({ bankTransactionId })
        .where(
          and(
            eq(ecommerceTransactions.integrationId, integration.id),
            eq(ecommerceTransactions.externalId, externalId)
          )
        );
    },
    async documentFor(externalId) {
      const [row] = await db
        .select({ id: invoices.id, status: invoices.status })
        .from(ecommerceTransactions)
        .innerJoin(invoices, eq(invoices.id, ecommerceTransactions.invoiceId))
        .where(
          and(
            eq(ecommerceTransactions.integrationId, integration.id),
            eq(ecommerceTransactions.externalId, externalId)
          )
        );
      return row ?? null;
    },
    async pendingRefunds() {
      const rows = await db
        .select()
        .from(ecommerceTransactions)
        .where(
          and(
            eq(ecommerceTransactions.integrationId, integration.id),
            eq(ecommerceTransactions.transactionType, "refund"),
            isNull(ecommerceTransactions.invoiceId)
          )
        );
      return rows.map((r: typeof ecommerceTransactions.$inferSelect) => ({
        id: r.id,
        externalId: r.externalId,
        transactionDate: r.transactionDate,
        metadata: r.metadata ? (JSON.parse(r.metadata) as Record<string, unknown>) : {},
      }));
    },
  };
}

/**
 * A 'syncing' claim older than this is treated as abandoned (the process died
 * mid-sync) and may be taken over. Running syncs refresh updated_at per page
 * (ctx.heartbeat), so a healthy long sync is never taken over.
 */
export const SYNC_CLAIM_STALE_SECONDS = 15 * 60;

/**
 * Run a sync to completion. 503 when not connected or unreachable; the row
 * records `success` only after every page was imported.
 */
export async function syncIntegration(
  integration: EcommerceIntegration,
  actorUserId: string | null
): Promise<SyncCounts & { status: "success" }> {
  if (integration.connectionStatus !== "connected" || !integration.isActive) {
    throw new DomainError(
      "INTEGRATION_NOT_CONNECTED",
      503,
      { connectionStatus: integration.connectionStatus },
      "This integration is not connected. Connect it with valid credentials first."
    );
  }
  const claimed = await pool.query(
    `UPDATE ecommerce_integrations SET sync_status = 'syncing', sync_error = NULL, updated_at = now()
      WHERE id = $1
        AND (COALESCE(sync_status, 'never') <> 'syncing'
             OR updated_at < now() - make_interval(secs => $2::double precision))
      RETURNING id`,
    [integration.id, SYNC_CLAIM_STALE_SECONDS]
  );
  if (!claimed.rows.length) {
    throw new DomainError("SYNC_IN_PROGRESS", 409, undefined, "A sync is already running");
  }
  const startedAt = new Date();
  try {
    const ctx = makeContext(integration, actorUserId);
    const { syncedThrough, ...counts } =
      integration.platform === "shopify" ? await syncShopify(ctx) : await syncStripePayouts(ctx);
    // A resumed run that finished an earlier run's head pass is only complete up
    // to where that head pass began; the next sync re-reads from there.
    const watermark = syncedThrough && syncedThrough < startedAt ? syncedThrough : startedAt;
    // Only while the credential is still the one this sync ran with: a reconnect
    // with a new key mid-sync reset lastSyncAt, and this run's watermark belongs
    // to the old account.
    await finishSync(integration, {
      syncStatus: "success",
      lastSyncAt: watermark,
      syncError: null,
      updatedAt: new Date(),
    });
    return { ...counts, status: "success" };
  } catch (err) {
    const auth = err instanceof PlatformAuthError;
    await finishSync(integration, {
      syncStatus: "failed",
      syncError: (err as Error).message?.slice(0, 500) ?? "sync failed",
      ...(auth ? { connectionStatus: "error" as const, isActive: false } : {}),
      updatedAt: new Date(),
    });
    log.warn(
      { integrationId: integration.id, err: (err as Error).message },
      "E-commerce sync failed"
    );
    if (auth) {
      throw new DomainError(
        "INVALID_CREDENTIALS",
        503,
        undefined,
        "The platform no longer accepts the stored credentials. Reconnect the integration."
      );
    }
    mapPlatformError(err);
  }
}
