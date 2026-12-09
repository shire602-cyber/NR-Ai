import type { EcommerceIntegration } from "../../../shared/schema";
import type { Queryable } from "../connectors/pq";

/** The platform refused the credentials (HTTP 401/403). */
export class PlatformAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlatformAuthError";
  }
}

/** The platform answered with an unexpected status or shape. */
export class PlatformError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlatformError";
  }
}

export interface SyncCounts {
  imported: number;
  skipped: number;
  documents: number;
  pending: number;
  /**
   * Everything created before this instant has been read. Set when a resumed run
   * finishes work that began in an earlier run; lastSyncAt then advances only
   * this far (never past the run start). Not part of the API response.
   */
  syncedThrough?: Date;
}

export interface RecordTransactionInput {
  externalId: string;
  transactionType: string;
  amount: string; // major units, signed
  currency: string;
  customerName?: string | null;
  customerEmail?: string | null;
  description?: string | null;
  status: string;
  transactionDate: string; // ISO
  platformFees?: string | null;
  netAmount?: string | null;
  metadata?: Record<string, unknown>;
}

export interface StoredTransaction {
  id: string;
  externalId: string;
  transactionDate: Date;
  metadata: Record<string, unknown>;
}

export interface AdapterContext {
  companyId: string;
  actorUserId: string | null;
  integration: EcommerceIntegration;
  credentials: { accessToken: string | null; apiKey: string | null };
  /** Refresh the sync claim so a long run is not taken over as stale. */
  heartbeat(): Promise<void>;
  /** Run `fn` in one database transaction (commit on return, roll back on throw). */
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  /** Insert once; null when this external id was already imported. Pass `tx` to join a transaction. */
  recordTransaction(input: RecordTransactionInput, tx?: Queryable): Promise<string | null>;
  linkDocument(externalId: string, invoiceId: string, status?: string): Promise<void>;
  linkBankTransaction(externalId: string, bankTransactionId: string, tx?: Queryable): Promise<void>;
  documentFor(externalId: string): Promise<{ id: string; status: string } | null>;
  pendingRefunds(): Promise<StoredTransaction[]>;
}
