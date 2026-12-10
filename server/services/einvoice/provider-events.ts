/**
 * Durable inbox for ASP events (E1, A-Cube; provider-neutral).
 *
 * Webhooks are answered 200 as soon as the signed request is stored in einvoice_provider_events
 * (unique per provider event id, so A-Cube's 15 retries over ~10 h land on one row). The
 * "einvoice.providerEvents" job claims due rows (FOR UPDATE SKIP LOCKED + lease), processes them
 * and backs off on failure; the "einvoice.acubePoll" job is the fallback when a webhook is late
 * or lost: it refreshes documents still in flight and enqueues incoming documents it has not
 * seen, through the same inbox.
 *
 * Processing never trusts the payload's status: it re-reads the resource from the provider. E2: the
 * provider-specific reads go through optional EInvoiceProvider hooks (inboundOwner, fetchSource,
 * legalEntityPatch, listInbound), so this file names no provider; webhook routes normalise each
 * provider's payload to { documentId, documentType, status } before enqueueing.
 *   document.delivered (invoice.outbound / credit_note.outbound) -> refresh delivery + reporting
 *   document.received  (invoice.inbound / credit_note.inbound)   -> fetch source XML ->
 *                        processInboundEInvoice (a DRAFT bill tagged origin "einvoice")
 *   legal_entity.synchronized                                    -> update the legal entity
 */
import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { recordAudit } from "../audit.service";
import { recordInboundExchange } from "./exchange/exchange-tracks";
import { db } from "../../db";
import { databaseUtcNow } from "../../config/database-time";
import { rowsOf } from "../../ledger/tx";
import {
  companies,
  einvoiceDocuments,
  einvoiceInboundDocuments,
  einvoiceLegalEntities,
  einvoiceProviderEvents,
  type EInvoiceLegalEntity,
  type EInvoiceProviderEvent,
} from "../../../shared/schema";
import { storage } from "../../storage";
import { createLogger } from "../../config/logger";
import {
  EInvoiceProviderError,
  type EInvoiceDocumentRef,
  type EInvoiceProvider,
} from "../einvoice-provider";
import {
  InboundLegalEntityChangedError,
  InboundProviderChangedError,
  InboundTaxpayerChangedError,
  currentProviderReceiptTin,
  isCurrentReceiptEnvironment,
  parseInboundUbl,
  processInboundEInvoice,
  readInboundCompany,
  sameInboundRegistration,
} from "./inbound";
import { refreshAndPersist } from "./workflow";
import {
  companyTin,
  currentOnboardingEntity,
  getLegalEntity,
  lockOnboardingCompany,
  matchesCompanyTin,
  matchesOnboardingCompany,
  matchesProviderEntityOwner,
  matchesTaxpayerVat,
  peppolAddressFor,
  updateLegalEntityRowIfCurrent,
} from "./legal-entities";
import { getCompanyEInvoiceProvider } from "./providers/company-provider";
import { providerModule } from "./providers/registry";
import { isCreditNoteDocumentType, isUaeTin } from "./pint-ae-codes";
import { projectEInvoiceLegacyStatus, storedReportingEvidence } from "./tracks";

const log = createLogger("einvoice-provider-events");

export const PROVIDER_EVENTS_JOB = "einvoice.providerEvents";
export const ACUBE_POLL_JOB = "einvoice.acubePoll";
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
export const INFLIGHT_FRESH_BATCH = 200;
export const INFLIGHT_AGED_BATCH = 50;
export const INFLIGHT_POLL_TICK_MS = 10 * 60 * 1000;
const INFLIGHT_FRESH_MAX_AGE_MS = DAY_MS;
/**
 * Minimum poll interval by document age for aged in-flight documents (age >= 1 day).
 * Every waiting document remains eligible at least once every 24 hours.
 */
const INFLIGHT_AGED_POLL_TIERS: ReadonlyArray<{ maxAgeMs: number | null; gapMs: number }> = [
  { maxAgeMs: 7 * DAY_MS, gapMs: HOUR_MS },
  { maxAgeMs: 30 * DAY_MS, gapMs: 6 * HOUR_MS },
  { maxAgeMs: null, gapMs: DAY_MS },
];
const MAX_ATTEMPTS = 10;
/**
 * A verified, company-scoped callback is retried with capped exponential backoff (30 s doubling to
 * 1 h, about 11 h in all, longer than the provider's own ~10 h retry) and then dead-lettered for an
 * operator to requeue. A wait for provider configuration is not a failure and never counts.
 */
export const MAX_SCOPED_ATTEMPTS = 20;
export const DEAD_LETTER = "Provider event exceeded its retry budget";
const LEASE_MS = 5 * 60 * 1000;
const BASE_BACKOFF_MS = 30_000;
const OUTBOUND_REFERENCE_UNVERIFIED = "no document in this company and environment";
const EVENT_FAILURE = "Provider event could not be processed";
const CALLBACK_FAILURE = "Provider callback could not be processed";
const CALLBACK_WAIT_CONFIG = "Provider event is waiting for provider configuration";
const INBOUND_FAILURE = "Inbound receipt could not be processed";
const INBOUND_WAIT_CONFIG = "Inbound receipt is waiting for provider configuration";
const INBOUND_WAIT_ENTITY = "Inbound receipt is waiting for legal entity activation";
const INBOUND_LEGACY_INACTIVE_SCOPE = "Receipt does not match the current provider and taxpayer";
const INBOUND_INACTIVE_TAXPAYER = "Receipt does not match the current taxpayer";
const INBOUND_WAIT_PROVIDER = "Inbound receipt is waiting for its original provider selection";
const LEGAL_ENTITY_WAIT_RESERVATION = "Provider event is waiting for verified reservation";
const LEGAL_ENTITY_UNRESERVED = "legal entity not reserved by us";
const LEGACY_INBOUND_RECHECK = "Legacy inbound receipt requires reconciliation";
const LEGACY_INBOUND_CHECKED = "Legacy inbound receipt was checked";
const LEGACY_INBOUND_VALIDATION = "inbound document failed validation";

export type CanonicalEventType =
  | "document.delivered"
  | "document.received"
  | "legal_entity.synchronized";

/** A-Cube's prose names and its OpenAPI enum names map to one vocabulary. */
export function canonicalEventType(
  payload: Record<string, unknown>,
  declared?: string | null
): CanonicalEventType | null {
  const t = String(declared ?? payload.eventType ?? payload.event ?? "").toLowerCase();
  if (t === "legal_entity.synchronized" || (!t && payload.legalEntityId && payload.action)) {
    return "legal_entity.synchronized";
  }
  if (t === "document.received" || t === "invoice.inbound" || t === "credit_note.inbound") {
    return "document.received";
  }
  if (t === "document.delivered" || t === "invoice.outbound" || t === "credit_note.outbound") {
    return "document.delivered";
  }
  if (!t && payload.documentId) {
    return String(payload.status ?? "").toLowerCase() === "received"
      ? "document.received"
      : "document.delivered";
  }
  return null;
}

/** Inbound webhooks and the poll discover the same immutable provider document. */
export function providerEventKey(type: CanonicalEventType, payload: Record<string, unknown>) {
  if (type === "document.received") return `doc:${String(payload.documentId)}:received`;
  if (typeof payload.eventId === "string" && payload.eventId) return payload.eventId;
  if (type === "legal_entity.synchronized") {
    return `le:${String(payload.legalEntityId)}:${String(payload.action)}:${String(payload.timestamp)}`;
  }
  return `doc:${String(payload.documentId)}:${String(payload.status ?? type)}`;
}

type ProviderEventInput = {
  provider: string;
  environment: string;
  type: CanonicalEventType;
  eventId: string;
  payload: Record<string, unknown>;
  companyId: string;
};

export async function enqueueProviderEvent(
  args: ProviderEventInput,
  conn: Pick<typeof db, "insert"> = db
): Promise<{ id: string | null; duplicate: boolean }> {
  const rows = await conn
    .insert(einvoiceProviderEvents)
    .values({
      provider: args.provider,
      environment: args.environment,
      eventId: `${args.companyId}:${createHash("sha256").update(args.eventId).digest("hex")}`,
      eventType: args.type,
      companyId: args.companyId,
      payload: args.payload,
      receivedAt: databaseUtcNow,
      nextAttemptAt: databaseUtcNow,
    })
    .onConflictDoNothing()
    .returning({ id: einvoiceProviderEvents.id });
  return { id: rows[0]?.id ?? null, duplicate: rows.length === 0 };
}

function matchesReceiptEntityIds(entity: EInvoiceLegalEntity, payload: Record<string, unknown>) {
  return (
    !entity.legalEntityId ||
    [payload.ownerLegalEntityId, payload.legalEntityUuid, payload.legalEntityId].every(
      (legalEntityId) => matchesProviderEntityOwner(entity, { legalEntityId })
    )
  );
}

/**
 * A callback addressed to this company that names another taxpayer or registration is refused
 * and audited. Only identifiers are recorded, never the payload.
 */
async function auditWrongTenantEvent(
  args: ProviderEventInput,
  reason: string,
  conn?: Parameters<typeof recordAudit>[0]["tx"]
) {
  await recordAudit({
    companyId: args.companyId,
    action: "einvoice.callback_wrong_tenant",
    entityType: "einvoice_provider_event",
    entityId: null,
    after: {
      provider: args.provider,
      environment: args.environment,
      eventType: args.type,
      documentId: typeof args.payload.documentId === "string" ? args.payload.documentId : null,
      reason,
    },
    tx: conn,
  });
}

/** Called only after a callback has passed the provider's signature and environment checks. */
export async function enqueueVerifiedProviderCallback(
  args: ProviderEventInput
): Promise<{ id: string | null; duplicate: boolean; ignored?: boolean }> {
  // Historical outbound tracking continues for the provider that holds the sent document.
  if (args.type !== "document.received") return enqueueProviderEvent(args);
  return db.transaction(async (tx) => {
    const ignored = { id: null, duplicate: false, ignored: true };
    const company = await readInboundCompany(args.companyId, tx);
    const tin = currentProviderReceiptTin(company, args.provider);
    if (
      !company ||
      !tin ||
      !isCurrentReceiptEnvironment(args.provider, args.environment) ||
      (args.payload.ownerFiscalId != null && args.payload.ownerFiscalId !== tin)
    ) {
      await auditWrongTenantEvent(args, "owner_or_environment_mismatch", tx);
      return ignored;
    }
    const entity = await getLegalEntity(
      args.companyId,
      args.provider,
      args.environment,
      tx,
      "share"
    );
    if (
      entity &&
      (!currentOnboardingEntity(company, entity, args.provider, args.environment) ||
        !matchesReceiptEntityIds(entity, args.payload))
    ) {
      await auditWrongTenantEvent(args, "legal_entity_mismatch", tx);
      return ignored;
    }
    // A current taxpayer's early receipts may wait for onboarding. The reserved TIN must
    // still match when the worker eventually obtains the XML and writes its draft bill.
    return enqueueProviderEvent(
      { ...args, payload: { ...args.payload, receiptTaxpayerTin: tin } },
      tx
    );
  });
}

async function claimEvents(opts: {
  id?: string;
  companyId?: string;
  provider?: EInvoiceProvider;
  limit: number;
}): Promise<EInvoiceProviderEvent[]> {
  // A lease that expired mid-processing is a crash or a hang and spends one failure. When that
  // failure reaches the retry budget the event is dead-lettered here, at claim time: settle only
  // runs when the worker survives, so an event that always crashes it would otherwise be
  // reclaimed forever. The budget is the same one settle applies.
  await db.execute(sql`
    UPDATE einvoice_provider_events e
       SET status = 'dead',
           failures = e.failures + 1,
           locked_until = NULL,
           processed_at = NULL,
           last_error = ${DEAD_LETTER}
     WHERE e.status = 'processing' AND e.locked_until < ${databaseUtcNow}
       AND e.failures + 1 >= CASE
             WHEN e.company_id IS NOT NULL
              AND lower(e.event_type) IN ('document.received', 'invoice.inbound', 'credit_note.inbound',
                                         'document.delivered', 'invoice.outbound', 'credit_note.outbound',
                                         'legal_entity.synchronized')
             THEN ${MAX_SCOPED_ATTEMPTS}::int ELSE ${MAX_ATTEMPTS}::int END
       ${opts.id ? sql`AND e.id = ${opts.id}` : sql``}
       ${opts.companyId ? sql`AND e.company_id = ${opts.companyId}` : sql``}
       ${opts.provider ? sql`AND e.provider = ${opts.provider.name} AND e.environment = ${opts.provider.environment}` : sql``}
  `);
  // Legacy "dead" rows used a generic error for both outages and missing configuration.
  // Recheck earlier ignores when the link activated later or its activation time is unknown.
  // Legacy processed rows are only revisited for an incomplete same-company receipt; the
  // worker independently verifies ownership and the original source hash before any repair.
  // An untouched inbox row was due on arrival, even if an older session stored its two
  // identical default timestamps in the database server's previous local time zone.
  const res = await db.execute(sql`
    UPDATE einvoice_provider_events e
       SET status = 'processing',
           attempts = e.attempts + 1,
           -- a lease that expired mid-processing is a failure (a crash), not a wait
           failures = e.failures + CASE WHEN e.status = 'processing' THEN 1 ELSE 0 END,
           legacy_recheck = CASE WHEN e.event_type = 'document.received' AND e.status = 'processed'
                        THEN true ELSE e.legacy_recheck END,
           last_error = CASE WHEN e.event_type = 'document.received' AND e.status = 'processed'
                        THEN ${LEGACY_INBOUND_RECHECK} ELSE e.last_error END,
           locked_until = ${databaseUtcNow} + (${LEASE_MS}::int * interval '1 millisecond')
     WHERE e.id IN (
       SELECT candidate.id
         FROM einvoice_provider_events candidate
         LEFT JOIN einvoice_legal_entities entity
           ON entity.company_id = candidate.company_id
          AND entity.provider = candidate.provider
          AND entity.environment = candidate.environment
        WHERE ((candidate.status = 'pending'
                   AND (candidate.next_attempt_at <= ${databaseUtcNow}
                        OR (candidate.attempts = 0 AND candidate.next_attempt_at = candidate.received_at)))
               OR (candidate.status = 'processing' AND candidate.locked_until < ${databaseUtcNow})
               OR (candidate.event_type = 'document.delivered' AND candidate.status = 'ignored'
                   AND candidate.last_error = ${OUTBOUND_REFERENCE_UNVERIFIED}
                   AND EXISTS (
                     SELECT 1 FROM einvoice_documents document
                      WHERE document.company_id = candidate.company_id
                        AND document.provider = candidate.provider
                        AND document.provider_message_id = candidate.payload->>'documentId'
                        AND document.validation->'submission'->>'environment' = candidate.environment
                   ))
               OR (candidate.event_type = 'legal_entity.synchronized'
                   AND candidate.status = 'ignored' AND candidate.last_error = ${LEGAL_ENTITY_UNRESERVED}
                   AND entity.legal_entity_id = candidate.payload->>'legalEntityId'
                   AND EXISTS (SELECT 1 FROM companies company
                     WHERE company.id = candidate.company_id AND company.einvoice_partner = candidate.provider))
               OR (candidate.company_id IS NOT NULL AND candidate.status = 'dead'
                   AND candidate.event_type IN ('document.received', 'document.delivered',
                                                'legal_entity.synchronized')
                   AND candidate.last_error = ${EVENT_FAILURE} AND candidate.next_attempt_at <= ${databaseUtcNow})
               OR (candidate.event_type = 'document.received'
                   AND candidate.company_id IS NOT NULL AND candidate.status = 'ignored'
                   AND candidate.last_error = ${LEGACY_INBOUND_VALIDATION})
               OR (candidate.event_type = 'document.received'
                   AND candidate.status = 'ignored'
                   AND candidate.last_error IN ('document belongs to no company of ours',
                                                'legal entity is not active')
                   AND (entity.activated_at IS NULL OR entity.activated_at > candidate.processed_at))
               OR (candidate.event_type = 'document.received'
                   AND ((candidate.status = 'ignored' AND candidate.last_error = ${INBOUND_LEGACY_INACTIVE_SCOPE})
                        OR (candidate.status = 'pending' AND candidate.last_error = ${INBOUND_WAIT_PROVIDER}))
                   AND candidate.payload->>'receiptTaxpayerTin' = entity.tin
                   AND EXISTS (
                     SELECT 1 FROM companies company
                      WHERE company.id = candidate.company_id AND company.deleted_at IS NULL
                        AND company.einvoice_partner = candidate.provider
                   ))
               OR (candidate.event_type = 'document.received' AND candidate.status = 'processed'
                   AND candidate.last_error IS DISTINCT FROM ${LEGACY_INBOUND_CHECKED}
                   AND EXISTS (
                     SELECT 1
                       FROM einvoice_inbound_documents incomplete
                       LEFT JOIN einvoice_archive archive ON archive.company_id = incomplete.company_id
                        AND archive.sha256 = incomplete.sha256
                        AND archive.direction = 'inbound' AND archive.kind = 'received'
                        AND (archive.provider IS NULL OR archive.provider = candidate.provider)
                      WHERE incomplete.company_id = candidate.company_id
                        AND (
                          incomplete.archive_id IS DISTINCT FROM archive.id
                          OR archive.id IS NULL
                          OR (incomplete.document_type IN ('380', '480')
                              AND incomplete.status IN ('failed', 'received', 'bill_created')
                              AND incomplete.bill_id IS NULL)
                          OR (incomplete.status = 'credit_created' AND incomplete.debit_note_id IS NULL)
                        )
                        AND (archive.provider_message_id = candidate.payload->>'documentId'
                             OR (archive.provider_message_id IS NULL
                                 AND (NULLIF(candidate.payload->>'documentNumber', '') IS NULL
                                      OR incomplete.document_number = candidate.payload->>'documentNumber')
                                 AND NOT EXISTS (
                                   SELECT 1 FROM einvoice_archive known
                                    WHERE known.company_id = candidate.company_id
                                      AND known.direction = 'inbound' AND known.kind = 'received'
                                      AND known.provider_message_id = candidate.payload->>'documentId'
                                      AND (known.provider IS NULL OR known.provider = candidate.provider)
                                 )))
                   )
                   -- An old archive has no environment marker. A shared message id does
                   -- not establish which of two scoped inboxes originally supplied it.
                   AND NOT EXISTS (
                     SELECT 1 FROM einvoice_provider_events other
                      WHERE other.company_id = candidate.company_id
                        AND other.event_type = 'document.received'
                        AND other.payload->>'documentId' = candidate.payload->>'documentId'
                        AND (other.provider <> candidate.provider
                             OR other.environment <> candidate.environment)
                   )))
          AND (candidate.event_type <> 'document.received' OR candidate.company_id IS NULL
               OR (entity.status = 'active' AND entity.tin ~ '^1[0-9]{9}$'))
          ${opts.id ? sql`AND candidate.id = ${opts.id}` : sql``}
          ${opts.companyId ? sql`AND candidate.company_id = ${opts.companyId}` : sql``}
          ${opts.provider ? sql`AND candidate.provider = ${opts.provider.name} AND candidate.environment = ${opts.provider.environment}` : sql``}
        ORDER BY candidate.received_at
        LIMIT ${opts.limit}
        FOR UPDATE OF candidate SKIP LOCKED)
    RETURNING e.id, e.provider, e.environment, e.event_id AS "eventId",
              e.event_type AS "eventType", e.company_id AS "companyId", e.payload,
              e.status, e.attempts, e.failures, e.legacy_recheck AS "legacyRecheck",
              e.next_attempt_at AS "nextAttemptAt",
              e.locked_until AS "lockedUntil", e.last_error AS "lastError",
              e.received_at AS "receivedAt", e.processed_at AS "processedAt"`);
  return rowsOf<EInvoiceProviderEvent>(res);
}

type Outcome =
  | { status: "processed" | "ignored"; companyId?: string | null; note?: string }
  | { status: "awaiting-onboarding"; note?: string; receiptTaxpayerTin?: string };
type CompanyEvent = EInvoiceProviderEvent & { companyId: string };

async function handleDelivered(row: CompanyEvent, provider: EInvoiceProvider): Promise<Outcome> {
  const payload = row.payload as Record<string, unknown>;
  const documentId = typeof payload.documentId === "string" ? payload.documentId : "";
  if (!documentId.trim()) return { status: "ignored", note: "callback has no document ID" };
  const docs = await db
    .select()
    .from(einvoiceDocuments)
    .where(
      and(
        eq(einvoiceDocuments.companyId, row.companyId),
        eq(einvoiceDocuments.provider, row.provider),
        eq(einvoiceDocuments.providerMessageId, documentId),
        sql`${einvoiceDocuments.validation}->'submission'->>'environment' = ${row.environment}`
      )
    )
    .limit(2);
  const [doc] = docs;
  if (!doc) {
    // The callback can arrive before the sender commits the provider message ID.
    if (row.attempts < 3) throw new Error("Provider document is not attached yet");
    return { status: "ignored", note: OUTBOUND_REFERENCE_UNVERIFIED };
  }
  if (docs.length > 1) {
    return { status: "ignored", note: "provider document id is ambiguous" };
  }
  const invoice = await storage.getInvoice(doc.invoiceId, doc.companyId);
  const company = await storage.getCompany(doc.companyId);
  if (!invoice || !company) return { status: "ignored", note: "invoice or company gone" };
  const observedStatus = projectEInvoiceLegacyStatus(
    provider.name,
    doc.providerStatus,
    invoice.einvoiceStatus,
    storedReportingEvidence(doc)
  );
  if (observedStatus === "cleared") {
    return { status: "ignored", companyId: company.id, note: "already delivered and reported" };
  }
  const r = await refreshAndPersist({
    invoice,
    company,
    provider,
    source: "webhook",
    providerEventId: row.eventId,
  });
  if (!r.ok && r.status >= 500) throw new Error("Provider status could not be refreshed");
  return { status: "processed", companyId: company.id };
}

async function handleReceived(row: CompanyEvent, override?: EInvoiceProvider): Promise<Outcome> {
  const payload = row.payload as Record<string, unknown>;
  const company = await readInboundCompany(row.companyId);
  const tin = company && companyTin(company);
  if (
    !company ||
    !tin ||
    !matchesCompanyTin(company, tin) ||
    (payload.receiptTaxpayerTin != null && payload.receiptTaxpayerTin !== tin) ||
    (payload.ownerFiscalId != null && payload.ownerFiscalId !== tin)
  )
    return { status: "ignored", note: INBOUND_INACTIVE_TAXPAYER };
  if (company.einvoicePartner !== row.provider) {
    // Only callbacks/polls admitted under this taxpayer can use the original provider
    // after it is selected again. Unscoped legacy events may only be read while current.
    return payload.receiptTaxpayerTin === tin
      ? { status: "awaiting-onboarding", note: INBOUND_WAIT_PROVIDER }
      : { status: "ignored", note: INBOUND_INACTIVE_TAXPAYER };
  }
  if (!isCurrentReceiptEnvironment(row.provider, row.environment)) {
    throw new EInvoiceProviderError(
      "EINVOICE_PROVIDER_NOT_CONFIGURED",
      "Receipt environment changed"
    );
  }
  const le = await getLegalEntity(row.companyId, row.provider, row.environment);
  if (le && !currentOnboardingEntity(company, le, row.provider, row.environment)) {
    return { status: "ignored", note: INBOUND_INACTIVE_TAXPAYER };
  }
  if (le?.status !== "active") return { status: "awaiting-onboarding" };
  const provider = override ?? (await getCompanyEInvoiceProvider(row.companyId, row));
  if (!provider.inboundOwner || !provider.fetchSource) {
    return { status: "ignored", note: "provider has no document API" };
  }
  const documentId = typeof payload.documentId === "string" ? payload.documentId : "";
  if (!documentId.trim()) return { status: "ignored", note: "callback has no document ID" };
  const rawCode = String(payload.documentTypeCode ?? "");
  const documentCollection =
    payload.documentCollection === "invoice" || payload.documentCollection === "credit-note"
      ? payload.documentCollection
      : payload.documentType === "credit-note" || isCreditNoteDocumentType(rawCode)
        ? "credit-note"
        : "invoice";
  const ref: EInvoiceDocumentRef = {
    documentCollection,
    documentType: /^\d{2,3}$/.test(rawCode)
      ? rawCode
      : documentCollection === "credit-note"
        ? "381"
        : "380",
  };
  const eventInput = {
    provider: row.provider,
    environment: row.environment,
    type: "document.received" as const,
    eventId: row.eventId,
    payload,
    companyId: row.companyId,
  };
  if (!matchesReceiptEntityIds(le, payload)) {
    await auditWrongTenantEvent(eventInput, "legal_entity_mismatch");
    return { status: "ignored", note: "document does not match the linked legal entity" };
  }
  const owner = await provider.inboundOwner(documentId, ref, payload);
  if (
    !matchesProviderEntityOwner(le, owner) ||
    (owner.vatTrn != null && !matchesTaxpayerVat(tin, company.trnVatNumber, owner.vatTrn))
  ) {
    await auditWrongTenantEvent(eventInput, "provider_owner_mismatch");
    return { status: "ignored", note: "document does not match the linked legal entity" };
  }
  if (!owner.legalEntityId && !owner.tin && !owner.vatTrn)
    throw new Error("Provider did not confirm inbound ownership");
  const xml = await provider.fetchSource(documentId, ref);
  const legacyRecovery = isLegacyRecheck(row);
  let receivedId: string | null = null;
  try {
    const received = await processInboundEInvoice({
      company,
      xml,
      provider: row.provider,
      providerMessageId: documentId,
      onboardedEntity: le,
      legacyRecovery,
    });
    if (received.status >= 500) throw new Error("Inbound e-invoice processing is unavailable");
    if (typeof received.body.id === "string") receivedId = received.body.id;
    if (received.body.status === "unmatched") {
      return { status: "processed", companyId: company.id, note: LEGACY_INBOUND_CHECKED };
    }
    if (received.body.status === "credit-link-unverified") {
      return {
        status: "ignored",
        companyId: company.id,
        note: "Legacy credit requires administrator reconciliation",
      };
    }
    if (received.body.status === "invalid") {
      return {
        status: "processed",
        companyId: company.id,
        note: legacyRecovery ? LEGACY_INBOUND_CHECKED : "inbound document failed validation",
      };
    }
    if (
      received.body.status !== "received" &&
      received.body.status !== "credit_created" &&
      !(received.body.status === "bill_created" && typeof received.body.billId === "string")
    ) {
      throw new Error("Inbound e-invoice processing is incomplete");
    }
  } catch (err) {
    // A rejected document is final. Operational errors (including an unavailable draft owner
    // or a locked accounting period) remain visible to the inbox retry job.
    if (err instanceof InboundTaxpayerChangedError)
      return { status: "ignored", note: INBOUND_INACTIVE_TAXPAYER };
    if (err instanceof InboundProviderChangedError)
      return {
        status: "awaiting-onboarding",
        note: INBOUND_WAIT_PROVIDER,
        receiptTaxpayerTin: tin,
      };
    if (err instanceof InboundLegalEntityChangedError) return { status: "awaiting-onboarding" };
    const code = (err as { code?: string } | null)?.code;
    if (
      ![
        "EINVOICE_INBOUND_INVALID",
        "EINVOICE_INBOUND_SOURCE_CONFLICT",
        "EINVOICE_INBOUND_UNPARSEABLE",
        "EINVOICE_INBOUND_WRONG_RECIPIENT",
        "EINVOICE_INBOUND_INVALID_PARTICIPANT",
      ].includes(code ?? "")
    )
      throw err;
    return {
      status: "ignored",
      companyId: company.id,
      note:
        code === "EINVOICE_INBOUND_WRONG_RECIPIENT"
          ? "inbound document has a different buyer"
          : code === "EINVOICE_INBOUND_INVALID_PARTICIPANT"
            ? "inbound document has an invalid participant id"
            : code === "EINVOICE_INBOUND_SOURCE_CONFLICT"
              ? "inbound source differs from the original receipt"
              : "inbound source could not be validated",
    };
  }
  if (receivedId) {
    await recordInboundEvidence({
      row,
      companyId: company.id,
      inboundId: receivedId,
      xml,
      le,
      documentId,
    });
  }
  return {
    status: "processed",
    companyId: company.id,
    note: legacyRecovery ? LEGACY_INBOUND_CHECKED : undefined,
  };
}

/** A2: keep the received document's exchange evidence (ids, source hash, tracks) beside the draft. */
async function recordInboundEvidence(args: {
  row: CompanyEvent;
  companyId: string;
  inboundId: string;
  xml: string;
  le: EInvoiceLegalEntity;
  documentId: string;
}) {
  const [inbound] = await db
    .select()
    .from(einvoiceInboundDocuments)
    .where(
      and(
        eq(einvoiceInboundDocuments.companyId, args.companyId),
        eq(einvoiceInboundDocuments.id, args.inboundId)
      )
    )
    .limit(1);
  if (!inbound) return;
  const parsed = parseInboundUbl(args.xml);
  await recordInboundExchange({
    companyId: args.companyId,
    inboundDocumentId: inbound.id,
    provider: args.row.provider,
    environment: args.row.environment,
    providerDocumentId: args.documentId,
    providerLegalEntityId: args.le.legalEntityId,
    documentNumber: inbound.documentNumber,
    documentType: inbound.documentType,
    sha256: inbound.sha256,
    archiveId: inbound.archiveId,
    supplierParticipantId:
      parsed.supplierEndpointScheme && parsed.supplierEndpoint
        ? parsed.supplierEndpointScheme + ":" + parsed.supplierEndpoint
        : null,
    recipientParticipantId:
      parsed.buyerEndpointScheme && parsed.buyerEndpoint
        ? parsed.buyerEndpointScheme + ":" + parsed.buyerEndpoint
        : null,
    referencedDocumentNumber: parsed.referencedDocumentNumber,
    valid: (inbound.validation as { valid?: boolean } | null)?.valid === true,
  });
}

async function handleLegalEntity(row: CompanyEvent, provider: EInvoiceProvider): Promise<Outcome> {
  const payload = row.payload as Record<string, unknown>;
  const legalEntityId = typeof payload.legalEntityId === "string" ? payload.legalEntityId : null;
  const tin = typeof payload.tin === "string" ? payload.tin : null;
  const entity = await getLegalEntity(row.companyId, row.provider, row.environment);
  if (!entity) return { status: "ignored", note: LEGAL_ENTITY_UNRESERVED };
  if (!isUaeTin(entity.tin)) {
    return { status: "ignored", note: "stored taxpayer identity is invalid" };
  }
  if (tin && tin !== entity.tin) {
    return { status: "ignored", note: "event names a different taxpayer" };
  }
  const scopeCurrent = () =>
    providerModule(row.provider)?.environment(process.env) === row.environment;
  if (
    !scopeCurrent() ||
    !matchesOnboardingCompany(await storage.getCompany(row.companyId), row.provider, entity.tin)
  ) {
    return { status: "ignored", note: "company onboarding scope changed" };
  }
  const confirmedId = entity.legalEntityId;
  if (!confirmedId && entity.status === "reserved" && entity.lastAction === "RESERVE") {
    return { status: "awaiting-onboarding", note: LEGAL_ENTITY_WAIT_RESERVATION };
  }
  if (legalEntityId && legalEntityId !== confirmedId) {
    return { status: "ignored", note: "event names a different legal entity" };
  }
  if (!legalEntityId && !tin) {
    return { status: "ignored", note: "callback has no verifiable legal entity reference" };
  }
  if (!provider.legalEntityPatch || !confirmedId) {
    return { status: "ignored", note: "callback has no verifiable legal entity reference" };
  }
  // The event says something changed; the resource says what is true now.
  const current = await provider
    .legalEntityPatch(confirmedId, payload, entity.tin)
    .catch((err: unknown) => {
      if ((err as { code?: string } | null)?.code === "EINVOICE_PROVIDER_TIN_MISMATCH") {
        return false as const;
      }
      throw err;
    });
  if (current === false) {
    return { status: "ignored", note: "provider returned a different legal entity" };
  }
  if (!current) throw new Error("Legal entity status could not be confirmed");
  if (
    (current.legalEntityId && current.legalEntityId !== confirmedId) ||
    (current.peppolAddress && current.peppolAddress !== peppolAddressFor(entity.tin))
  ) {
    return { status: "ignored", note: "provider returned a different legal entity" };
  }
  if (current.status === "active" && entity.status !== "active") current.activatedAt = new Date();
  const updated = await db.transaction(async (tx) => {
    const latest = await lockOnboardingCompany(entity.companyId, tx);
    if (!scopeCurrent() || !matchesOnboardingCompany(latest, entity.provider, entity.tin))
      return null;
    const saved = await getLegalEntity(
      entity.companyId,
      entity.provider,
      entity.environment,
      tx,
      "update"
    );
    if (saved?.id !== entity.id || saved.tin !== entity.tin || saved.legalEntityId !== confirmedId)
      return null;
    return updateLegalEntityRowIfCurrent(entity, { ...current, lastError: null }, tx);
  });
  if (updated === null) {
    return {
      status: "ignored",
      note: "legal entity scope changed while the event was being verified",
    };
  }
  if (!updated) {
    return {
      status: "awaiting-onboarding",
      note: "Provider event is waiting for current legal entity state",
    };
  }
  return { status: "processed", companyId: entity.companyId };
}

async function processRow(row: CompanyEvent, override?: EInvoiceProvider): Promise<Outcome> {
  if (row.eventType === "document.received") return handleReceived(row, override);
  const provider = override ?? (await getCompanyEInvoiceProvider(row.companyId, row));
  switch (row.eventType as CanonicalEventType) {
    case "document.delivered":
      return handleDelivered(row, provider);
    case "legal_entity.synchronized":
      return handleLegalEntity(row, provider);
    default:
      return { status: "ignored", note: `unknown event ${row.eventType}` } as Outcome;
  }
}

/** The legacy marker is its own column so dead-lettering and requeue cannot erase it. */
function isLegacyRecheck(row: Pick<EInvoiceProviderEvent, "legacyRecheck" | "lastError">): boolean {
  return row.legacyRecheck || (row.lastError?.startsWith(LEGACY_INBOUND_RECHECK) ?? false);
}

export function eventBackoffMs(attempts: number): number {
  return Math.min(60 * 60 * 1000, BASE_BACKOFF_MS * 2 ** Math.max(0, attempts - 1));
}

async function settle(row: EInvoiceProviderEvent, provider?: EInvoiceProvider) {
  const claim = and(
    eq(einvoiceProviderEvents.id, row.id),
    eq(einvoiceProviderEvents.attempts, row.attempts),
    eq(einvoiceProviderEvents.status, "processing")
  );
  const scopedCallback = Boolean(row.companyId) && canonicalEventType({}, row.eventType) !== null;
  const inbound = scopedCallback && row.eventType === "document.received";
  const legacyRecheck = inbound && isLegacyRecheck(row);
  const retryAt = sql`${databaseUtcNow} + (${eventBackoffMs(row.attempts)}::int * interval '1 millisecond')`;
  const inboundNote = (note: string) =>
    legacyRecheck ? `${LEGACY_INBOUND_RECHECK}: ${note}` : note;
  try {
    const { companyId } = row;
    const out: Outcome = companyId
      ? await processRow({ ...row, companyId }, provider)
      : { status: "ignored", note: "event had no verified company scope" };
    if (out.status === "awaiting-onboarding") {
      await db
        .update(einvoiceProviderEvents)
        .set({
          status: "pending",
          processedAt: null,
          lockedUntil: null,
          lastError: inboundNote(out.note ?? INBOUND_WAIT_ENTITY),
          nextAttemptAt: retryAt,
          ...(out.receiptTaxpayerTin
            ? {
                payload: {
                  ...(row.payload as Record<string, unknown>),
                  receiptTaxpayerTin: out.receiptTaxpayerTin,
                },
              }
            : {}),
        })
        .where(claim);
      return "deferred";
    }
    await db
      .update(einvoiceProviderEvents)
      .set({
        status: out.status,
        processedAt: databaseUtcNow,
        lockedUntil: null,
        lastError: out.note ?? null,
        legacyRecheck: false,
        companyId: out.companyId ?? row.companyId ?? null,
      })
      .where(claim);
    return out.status;
  } catch (err) {
    const waitingForConfig =
      scopedCallback &&
      err instanceof EInvoiceProviderError &&
      err.code === "EINVOICE_PROVIDER_NOT_CONFIGURED";
    // Only a real failure spends the retry budget; a wait for configuration never does.
    const failures = row.failures + (waitingForConfig ? 0 : 1);
    const dead =
      !waitingForConfig && failures >= (scopedCallback ? MAX_SCOPED_ATTEMPTS : MAX_ATTEMPTS);
    await db
      .update(einvoiceProviderEvents)
      .set({
        status: dead ? "dead" : "pending",
        failures,
        processedAt: null,
        lockedUntil: null,
        lastError:
          dead && scopedCallback
            ? DEAD_LETTER
            : inbound
              ? inboundNote(waitingForConfig ? INBOUND_WAIT_CONFIG : INBOUND_FAILURE)
              : waitingForConfig
                ? CALLBACK_WAIT_CONFIG
                : scopedCallback
                  ? CALLBACK_FAILURE
                  : EVENT_FAILURE,
        nextAttemptAt: retryAt,
      })
      .where(claim);
    if (waitingForConfig) return "deferred";
    log.warn({ id: row.id, eventType: row.eventType, attempts: row.attempts }, "event retry");
    return dead ? "dead" : "retrying";
  }
}

/** Process due inbox rows (or one row by id). */
export async function runProviderEvents(
  opts: { id?: string; companyId?: string; limit?: number; provider?: EInvoiceProvider } = {}
): Promise<{ claimed: number; processed: number; failed: number }> {
  const provider = opts.companyId || opts.id ? opts.provider : undefined;
  const rows = await claimEvents({ ...opts, limit: opts.limit ?? 25, provider });
  let processed = 0;
  let failed = 0;
  for (const row of rows) {
    const out = await settle(row, provider);
    if (out === "processed" || out === "ignored") processed++;
    else if (out !== "deferred") failed++;
  }
  return { claimed: rows.length, processed, failed };
}

function msIntervalSql(ms: number): SQL {
  return sql`(${ms}::double precision * interval '1 millisecond')`;
}

function agedPollGapSql(ageReference: SQL, nowParam: SQL): SQL {
  const branches = INFLIGHT_AGED_POLL_TIERS.map((tier) => {
    const gap = msIntervalSql(tier.gapMs);
    if (tier.maxAgeMs === null) return sql`ELSE ${gap}`;
    const cutoff = sql`${nowParam} - ${msIntervalSql(tier.maxAgeMs)}`;
    return sql`WHEN ${ageReference} > ${cutoff} THEN ${gap}`;
  });
  return sql`(CASE ${sql.join(branches, sql` `)} END)`;
}

/**
 * Selects a bounded, company-interleaved rotating ring window over the due set so permanently
 * failing documents (whose updated_at never advances) cannot starve later due rows.
 */
async function selectRotatingBatch(
  dueFilter: SQL,
  cap: number,
  tickIndex: bigint
): Promise<Array<{ invoiceId: string; companyId: string }>> {
  const tickParam = tickIndex.toString();
  const res = await db.execute(sql`
    WITH due AS (
      SELECT ${einvoiceDocuments.invoiceId} AS invoice_id,
             ${einvoiceDocuments.companyId} AS company_id,
             ${einvoiceDocuments.id} AS id,
             ROW_NUMBER() OVER (
               PARTITION BY ${einvoiceDocuments.companyId}
               ORDER BY ${einvoiceDocuments.id} ASC
             ) AS company_rank
        FROM ${einvoiceDocuments}
       WHERE ${dueFilter}
    ),
    ordered AS (
      SELECT due.invoice_id,
             due.company_id,
             (ROW_NUMBER() OVER (
               ORDER BY due.company_rank ASC, due.company_id ASC, due.id ASC
             ) - 1)::bigint AS pos,
             (COUNT(*) OVER ())::bigint AS total
        FROM due
    ),
    windowed AS (
      SELECT ordered.invoice_id,
             ordered.company_id,
             ordered.pos,
             ordered.total,
             (
               (((${tickParam}::bigint * ${cap}::bigint) % ordered.total) + ordered.total)
               % ordered.total
             ) AS start_pos
        FROM ordered
    )
    SELECT windowed.invoice_id AS "invoiceId",
           windowed.company_id AS "companyId"
      FROM windowed
     WHERE (((windowed.pos - windowed.start_pos) % windowed.total) + windowed.total)
           % windowed.total < ${cap}::bigint
     ORDER BY windowed.pos ASC
     LIMIT ${cap}
  `);
  return rowsOf<{ invoiceId: string; companyId: string }>(res);
}

/**
 * Polling fallback (E1; provider-neutral since E2): refresh the provider's documents still in
 * flight (delivery, recipient decision or reporting) and enqueue incoming documents not seen before.
 * Runs only for `providerName` (each provider has its own job).
 */
export async function runProviderPoll(
  providerName: string,
  opts: { provider?: EInvoiceProvider; companyId?: string; now?: Date } = {}
): Promise<{ refreshed: number; enqueued: number }> {
  const module = providerModule(providerName);
  if (!module || (opts.provider && opts.provider.name !== providerName)) {
    return { refreshed: 0, enqueued: 0 };
  }
  const environment = opts.provider?.environment ?? module.environment(process.env);
  const providers = new Map<string, Promise<EInvoiceProvider | null>>();
  function resolve(companyId: string): Promise<EInvoiceProvider | null> {
    const existing = providers.get(companyId);
    if (existing) return existing;
    const provider =
      opts.provider && opts.companyId === companyId
        ? Promise.resolve(opts.provider)
        : getCompanyEInvoiceProvider(companyId, { provider: providerName, environment }).catch(
            () => null
          );
    providers.set(companyId, provider);
    return provider;
  }

  // A provider can acknowledge recipient receipt before the final buyer decision.
  const awaitingFollowUp =
    providerName === "acube"
      ? sql`(${einvoiceDocuments.status} = 'submitted'
             OR (${einvoiceDocuments.status} IN ('accepted', 'cleared')
                 AND lower(btrim(${einvoiceDocuments.providerStatus})) IS DISTINCT FROM 'accepted'))`
      : sql`lower(btrim(${einvoiceDocuments.providerStatus})) = 'delivery_success'`;
  const retryableDeliveryFailure =
    providerName === "acube"
      ? sql`OR ${einvoiceDocuments.deliveryStatus} = 'delivery_failed'`
      : sql``;
  const awaitingDelivery = sql<boolean>`(${einvoiceDocuments.deliveryStatus} IN ('queued', 'sending')
    ${retryableDeliveryFailure}
    OR (${einvoiceDocuments.deliveryStatus} IS NULL
        AND (${einvoiceDocuments.status} IN ('submitted', 'accepted') OR ${awaitingFollowUp}))
    OR (${einvoiceDocuments.deliveryStatus} = 'delivered' AND ${awaitingFollowUp}))`;
  const now = opts.now ?? new Date();
  const nowParam = sql`(${now.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;
  const ageRef = sql`COALESCE(${einvoiceDocuments.submittedAt}, ${einvoiceDocuments.createdAt})`;
  const freshCutoff = sql`${nowParam} - ${msIntervalSql(INFLIGHT_FRESH_MAX_AGE_MS)}`;
  const baseFilter = sql`(${einvoiceDocuments.provider} = ${providerName}
    ${opts.companyId ? sql`AND ${einvoiceDocuments.companyId} = ${opts.companyId}` : sql``}
    AND ${einvoiceDocuments.validation}->'submission'->>'environment' = ${environment}
    AND ${einvoiceDocuments.providerMessageId} IS NOT NULL
    AND ${awaitingDelivery})`;

  const tickIndex = BigInt(Math.floor(now.getTime() / INFLIGHT_POLL_TICK_MS));
  const freshInFlight = await selectRotatingBatch(
    sql`${baseFilter} AND ${ageRef} > ${freshCutoff}`,
    INFLIGHT_FRESH_BATCH,
    tickIndex
  );

  const agedGap = agedPollGapSql(ageRef, nowParam);
  const agedInFlight = await selectRotatingBatch(
    sql`${baseFilter}
      AND ${ageRef} <= ${freshCutoff}
      AND ${einvoiceDocuments.updatedAt} <= ${nowParam} - ${agedGap}`,
    INFLIGHT_AGED_BATCH,
    tickIndex
  );

  const seenInvoices = new Set<string>();
  const inFlight: Array<{ invoiceId: string; companyId: string }> = [];
  for (const doc of [...freshInFlight, ...agedInFlight]) {
    if (seenInvoices.has(doc.invoiceId)) continue;
    seenInvoices.add(doc.invoiceId);
    inFlight.push(doc);
  }
  let refreshed = 0;
  for (const doc of inFlight) {
    const provider = await resolve(doc.companyId);
    if (!provider?.capabilities.getStatus) continue;
    try {
      const invoice = await storage.getInvoice(doc.invoiceId, doc.companyId);
      const company = await storage.getCompany(doc.companyId);
      if (!invoice || !company) continue;
      const r = await refreshAndPersist({ invoice, company, provider, source: "poll" });
      if (r.ok) refreshed++;
    } catch {
      log.warn({ invoiceId: doc.invoiceId }, "poll refresh failed");
    }
  }

  if (!isCurrentReceiptEnvironment(providerName, environment)) return { refreshed, enqueued: 0 };
  const linked = await db
    .select({ company: companies, entity: einvoiceLegalEntities })
    .from(einvoiceLegalEntities)
    .innerJoin(companies, eq(companies.id, einvoiceLegalEntities.companyId))
    .where(
      and(
        eq(einvoiceLegalEntities.provider, providerName),
        eq(einvoiceLegalEntities.environment, environment),
        eq(einvoiceLegalEntities.status, "active"),
        eq(companies.einvoicePartner, providerName),
        isNull(companies.deletedAt),
        opts.companyId ? eq(einvoiceLegalEntities.companyId, opts.companyId) : undefined
      )
    );
  let enqueued = 0;
  for (const { company, entity } of linked) {
    if (
      !entity.legalEntityId ||
      !currentOnboardingEntity(company, entity, providerName, environment)
    )
      continue;
    const provider = await resolve(entity.companyId);
    if (!provider?.listInbound) continue;
    try {
      const items = await provider.listInbound({ legalEntityIds: [entity.legalEntityId] });
      if (!items.length) continue;
      const fresh = await db.transaction(async (tx) => {
        // Provider, taxpayer and registration changes take effect before accepting new receipts.
        const selected = await readInboundCompany(entity.companyId, tx);
        if (!selected || !isCurrentReceiptEnvironment(providerName, environment)) return 0;
        const current = await getLegalEntity(
          entity.companyId,
          providerName,
          environment,
          tx,
          "share"
        );
        if (
          !current ||
          !currentOnboardingEntity(selected, current, providerName, environment) ||
          !sameInboundRegistration(current, entity)
        )
          return 0;
        let added = 0;
        for (const item of items) {
          if (
            !matchesProviderEntityOwner(current, {
              legalEntityId: item.legalEntityId,
              tin: item.ownerFiscalId,
            })
          )
            continue;
          const documentCollection =
            item.documentCollection ??
            (isCreditNoteDocumentType(item.documentType) ? "credit-note" : "invoice");
          const payload: Record<string, unknown> = {
            documentId: item.providerMessageId,
            documentNumber: item.documentNumber ?? null,
            documentType: documentCollection,
            documentCollection,
            documentTypeCode: item.documentType,
            status: "received",
            source: "poll",
            receiptTaxpayerTin: current.tin,
          };
          if (item.legalEntityId) payload.ownerLegalEntityId = item.legalEntityId;
          if (item.ownerFiscalId) payload.ownerFiscalId = item.ownerFiscalId;
          const res = await enqueueProviderEvent(
            {
              provider: providerName,
              environment,
              companyId: entity.companyId,
              type: "document.received",
              eventId: providerEventKey("document.received", payload),
              payload,
            },
            tx
          );
          if (!res.duplicate) added++;
        }
        return added;
      });
      enqueued += fresh;
    } catch {
      log.warn(
        { companyId: entity.companyId, provider: providerName },
        "provider inbox poll failed"
      );
    }
  }
  return { refreshed, enqueued };
}

/** E1: the A-Cube poll job (einvoice.acubePoll); see runProviderPoll. */
export function runAcubePoll(
  opts: { provider?: EInvoiceProvider; companyId?: string; now?: Date } = {}
): Promise<{ refreshed: number; enqueued: number }> {
  return runProviderPoll("acube", opts);
}

/** Counts for the settings card (last events, failures needing attention). */
export async function providerEventSummary(companyId: string) {
  const rows = await db
    .select({ status: einvoiceProviderEvents.status, n: sql<number>`count(*)::int` })
    .from(einvoiceProviderEvents)
    .where(
      and(
        eq(einvoiceProviderEvents.companyId, companyId),
        inArray(einvoiceProviderEvents.status, ["pending", "processing", "dead"])
      )
    )
    .groupBy(einvoiceProviderEvents.status);
  return Object.fromEntries(rows.map((r) => [r.status, r.n]));
}

/** Dead-lettered events of one company, for an operator to inspect. */
export async function listDeadProviderEvents(companyId: string, limit = 50) {
  return db
    .select({
      id: einvoiceProviderEvents.id,
      eventType: einvoiceProviderEvents.eventType,
      provider: einvoiceProviderEvents.provider,
      environment: einvoiceProviderEvents.environment,
      attempts: einvoiceProviderEvents.attempts,
      receivedAt: einvoiceProviderEvents.receivedAt,
    })
    .from(einvoiceProviderEvents)
    .where(
      and(
        eq(einvoiceProviderEvents.companyId, companyId),
        eq(einvoiceProviderEvents.status, "dead"),
        eq(einvoiceProviderEvents.lastError, DEAD_LETTER)
      )
    )
    .orderBy(asc(einvoiceProviderEvents.receivedAt))
    .limit(Math.min(Math.max(limit, 1), 200));
}

/** Put one dead-lettered event of this company back in the queue with a fresh retry budget. */
export async function requeueDeadProviderEvent(companyId: string, id: string): Promise<boolean> {
  const rows = await db
    .update(einvoiceProviderEvents)
    .set({
      status: "pending",
      attempts: 0,
      failures: 0,
      lockedUntil: null,
      processedAt: null,
      lastError: null,
      nextAttemptAt: databaseUtcNow,
    })
    .where(
      and(
        eq(einvoiceProviderEvents.id, id),
        eq(einvoiceProviderEvents.companyId, companyId),
        eq(einvoiceProviderEvents.status, "dead"),
        eq(einvoiceProviderEvents.lastError, DEAD_LETTER)
      )
    )
    .returning({ id: einvoiceProviderEvents.id });
  return rows.length === 1;
}
