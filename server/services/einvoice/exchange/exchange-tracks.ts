/**
 * A2: per-document exchange evidence and the four independent status tracks.
 *
 *   validation      did the document pass PINT AE validation (here or at the provider)
 *   dispatch        did it leave us and reach the provider / Peppol network (or is that unknown)
 *   buyer_delivery  did the buyer's provider receive it, and what did the buyer decide
 *   reporting       the tax-reporting outcome; stays pending / unknown until it is evidenced
 *
 * Each track carries its own state, raw provider word, provider time and recorded time, so a
 * successful delivery never hides an unknown tax outcome. Every observation is also kept in an
 * append-only log. Provider words are mapped only where status-meanings.ts says the meaning is
 * documented; everything else stays `unmapped` with its raw word.
 */
import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { db } from "../../../db";
import { createLogger } from "../../../config/logger";
import {
  einvoiceArchive,
  einvoiceExchangeDocuments,
  einvoiceExchangeMissedObservations,
  einvoiceExchangeObservations,
  einvoiceLegalEntities,
  invoices,
  type EInvoiceDocument,
  type EInvoiceExchangeDocument,
} from "../../../../shared/schema";
import { first, parseXml, partyPeppolEndpoint } from "../dom";
import { documentProviderEnvironment, getEInvoiceDocument, type EInvoiceDb } from "../store";
import {
  classifyProviderStatus,
  observationIsStale,
  type ExchangeTrack,
  type MeaningConfirmation,
} from "./status-meanings";

const log = createLogger("einvoice-exchange");

let missedWrites = 0;
/**
 * Evidence writes that failed since this process started. An in-process counter used by tests; it
 * is not exposed by any health check or screen yet.
 */
export function exchangeWriteFailureCount(): number {
  return missedWrites;
}

export interface EvidenceWriteContext {
  companyId: string;
  invoiceId?: string | null;
  inboundDocumentId?: string | null;
  operation: string;
  providerStatus?: string | null;
  observedAt?: Date | null;
}

type Savepointable = {
  transaction?: (f: (tx: EInvoiceDb) => Promise<void>) => Promise<void>;
};

/**
 * Run evidence writes in a savepoint so a failure can never poison the caller's transaction. A
 * failure is logged at error level with the company and invoice and leaves a marker row (in its
 * own savepoint) in einvoice_exchange_missed_observations, so a missed provider observation is
 * never silent. Nothing reads the markers automatically yet; they are for an operator or a later
 * reconcile.
 */
async function isolated(
  conn: EInvoiceDb,
  context: EvidenceWriteContext,
  fn: (c: EInvoiceDb) => Promise<void>
): Promise<void> {
  const t = (conn as unknown as Savepointable).transaction;
  try {
    if (t) await t.call(conn, fn);
    else await fn(conn);
  } catch (err) {
    missedWrites++;
    const message = (err as Error).message;
    log.error(
      {
        err: message,
        companyId: context.companyId,
        invoiceId: context.invoiceId ?? null,
        inboundDocumentId: context.inboundDocumentId ?? null,
        operation: context.operation,
      },
      "exchange evidence write failed; a missed-observation marker was recorded"
    );
    await recordMissedObservation(conn, context, message);
  }
}

async function recordMissedObservation(
  conn: EInvoiceDb,
  context: EvidenceWriteContext,
  error: string
): Promise<void> {
  const write = async (c: EInvoiceDb) => {
    await c.insert(einvoiceExchangeMissedObservations).values({
      companyId: context.companyId,
      invoiceId: context.invoiceId ?? null,
      inboundDocumentId: context.inboundDocumentId ?? null,
      operation: context.operation,
      providerStatus: context.providerStatus ?? null,
      observedAt: context.observedAt ?? null,
      error: error.slice(0, 500),
    });
  };
  try {
    const t = (conn as unknown as Savepointable).transaction;
    if (t) await t.call(conn, write);
    else await write(conn);
  } catch (err) {
    log.error(
      { err: (err as Error).message, companyId: context.companyId },
      "could not record the missed exchange observation"
    );
  }
}

type ObservationSource = "webhook" | "poll" | "local" | "user";

const COLUMNS = {
  validation: {
    state: "validationState",
    raw: "validationRaw",
    observedAt: "validationObservedAt",
    at: "validationAt",
  },
  dispatch: {
    state: "dispatchState",
    raw: "dispatchRaw",
    observedAt: "dispatchObservedAt",
    at: "dispatchAt",
  },
  buyer_delivery: {
    state: "buyerDeliveryState",
    raw: "buyerDeliveryRaw",
    observedAt: "buyerDeliveryObservedAt",
    at: "buyerDeliveryAt",
  },
  reporting: {
    state: "reportingState",
    raw: "reportingRaw",
    observedAt: "reportingObservedAt",
    at: "reportingAt",
  },
} as const satisfies Record<ExchangeTrack, Record<string, keyof EInvoiceExchangeDocument>>;

export interface TrackObservation {
  exchangeId: string;
  companyId: string;
  track: ExchangeTrack;
  source: ObservationSource;
  /** The provider's own status word, kept verbatim. */
  raw?: string | null;
  /** A state this application decided itself (no provider word). */
  localState?: string;
  provider?: string | null;
  observedAt?: Date | null;
  now?: Date;
  /** Same key, same exchange document, same track: recorded once. */
  dedupeKey?: string;
  note?: string | null;
}

export interface ObservationResult {
  duplicate: boolean;
  applied: boolean;
  state: string;
  confirmation: MeaningConfirmation;
}

/** Record one observation and, unless it is stale, move the track. Idempotent per dedupe key. */
export async function recordObservation(
  obs: TrackObservation,
  conn: EInvoiceDb = db
): Promise<ObservationResult> {
  const now = obs.now ?? new Date();
  const classified = obs.localState
    ? {
        track: obs.track,
        state: obs.localState,
        confirmation: "local" as MeaningConfirmation,
        source: null,
      }
    : classifyProviderStatus(obs.provider, obs.raw);
  // A mapped provider word belongs to the track its meaning names; an unmapped one stays where
  // the caller read it.
  const track = classified.track ?? obs.track;
  const columns = COLUMNS[track];
  const [current] = await conn
    .select()
    .from(einvoiceExchangeDocuments)
    .where(
      and(
        eq(einvoiceExchangeDocuments.id, obs.exchangeId),
        eq(einvoiceExchangeDocuments.companyId, obs.companyId)
      )
    )
    .limit(1);
  if (!current) throw new Error("Exchange document not found for this company");

  const dedupeKey =
    obs.dedupeKey ??
    (obs.source === "local" || obs.source === "user"
      ? randomUUID()
      : createHash("sha256")
          .update(`${obs.raw ?? ""}|${obs.observedAt?.toISOString() ?? ""}`)
          .digest("hex"));
  const stale = observationIsStale({
    track,
    currentState: current[columns.state] as string,
    currentObservedAt: current[columns.observedAt] as Date | null,
    nextState: classified.state,
    nextObservedAt: obs.observedAt ?? null,
    fromProvider: obs.source === "webhook" || obs.source === "poll",
  });
  const inserted = await conn
    .insert(einvoiceExchangeObservations)
    .values({
      companyId: obs.companyId,
      exchangeDocumentId: obs.exchangeId,
      track,
      rawStatus: obs.raw ?? null,
      state: classified.state,
      meaning: classified.confirmation,
      source: obs.source,
      observedAt: obs.observedAt ?? null,
      recordedAt: now,
      applied: !stale,
      dedupeKey,
      note:
        obs.note ??
        (stale
          ? "not applied: older than, or ranked below, the state already recorded"
          : classified.confirmation === "unconfirmed"
            ? "provider word has no partner-documented meaning; stored raw"
            : null),
    })
    .onConflictDoNothing()
    .returning({ id: einvoiceExchangeObservations.id });
  if (inserted.length === 0) {
    return {
      duplicate: true,
      applied: false,
      state: current[columns.state] as string,
      confirmation: classified.confirmation,
    };
  }
  if (!stale) {
    await conn
      .update(einvoiceExchangeDocuments)
      .set({
        [columns.state]: classified.state,
        [columns.raw]: obs.raw ?? current[columns.raw] ?? null,
        [columns.observedAt]: obs.observedAt ?? current[columns.observedAt] ?? null,
        [columns.at]: now,
        updatedAt: now,
      } as Partial<typeof einvoiceExchangeDocuments.$inferInsert>)
      .where(eq(einvoiceExchangeDocuments.id, obs.exchangeId));
  }
  return {
    duplicate: false,
    applied: !stale,
    state: stale ? (current[columns.state] as string) : classified.state,
    confirmation: classified.confirmation,
  };
}

function endpointOf(xml: string | null | undefined) {
  if (!xml) return { supplier: null, buyer: null, referenced: null };
  try {
    const doc = parseXml(xml);
    const root = doc.documentElement as unknown as Element;
    const supplier = first(root, "cac:AccountingSupplierParty/cac:Party");
    const buyer = first(root, "cac:AccountingCustomerParty/cac:Party");
    const id = (p: ReturnType<typeof partyPeppolEndpoint>) => (p ? `${p.scheme}:${p.value}` : null);
    const referenced = first(root, "cac:BillingReference/cac:InvoiceDocumentReference/cbc:ID");
    return {
      supplier: supplier ? id(partyPeppolEndpoint(supplier)) : null,
      buyer: buyer ? id(partyPeppolEndpoint(buyer)) : null,
      referenced: referenced?.textContent?.trim() || null,
    };
  } catch {
    return { supplier: null, buyer: null, referenced: null };
  }
}

/** The exchange row for the invoice's current source revision, created on first use. */
export async function ensureOutboundExchange(
  companyId: string,
  invoiceId: string,
  doc: EInvoiceDocument | undefined,
  conn: EInvoiceDb = db,
  now: Date = new Date()
): Promise<EInvoiceExchangeDocument | null> {
  if (!doc?.xmlHash || !doc.provider) return null;
  const environment = documentProviderEnvironment(doc);
  if (!environment) return null;
  const [invoice] = await conn
    .select({ number: invoices.number, xml: invoices.einvoiceXml })
    .from(invoices)
    .where(and(eq(invoices.id, invoiceId), eq(invoices.companyId, companyId)))
    .limit(1);
  if (!invoice) return null;
  const [latest] = await conn
    .select()
    .from(einvoiceExchangeDocuments)
    .where(
      and(
        eq(einvoiceExchangeDocuments.companyId, companyId),
        eq(einvoiceExchangeDocuments.invoiceId, invoiceId)
      )
    )
    .orderBy(desc(einvoiceExchangeDocuments.documentVersion))
    .limit(1);
  let row = latest;
  if (!row || row.sourceSha256 !== doc.xmlHash) {
    const ends = endpointOf(invoice.xml);
    const [created] = await conn
      .insert(einvoiceExchangeDocuments)
      .values({
        companyId,
        direction: "outbound",
        provider: doc.provider,
        environment,
        invoiceId,
        documentNumber: invoice.number,
        documentType: doc.documentType ?? null,
        documentVersion: (latest?.documentVersion ?? 0) + 1,
        referencedDocumentNumber: ends.referenced,
        supplierParticipantId: ends.supplier,
        recipientParticipantId: ends.buyer,
        sourceSha256: doc.xmlHash,
        // The submission was validated before it could be queued.
        validationState: (doc.validation as { valid?: boolean } | null)?.valid
          ? "passed"
          : "pending",
        validationAt: (doc.validation as { valid?: boolean } | null)?.valid ? now : null,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .returning();
    row =
      created ??
      (
        await conn
          .select()
          .from(einvoiceExchangeDocuments)
          .where(
            and(
              eq(einvoiceExchangeDocuments.companyId, companyId),
              eq(einvoiceExchangeDocuments.invoiceId, invoiceId)
            )
          )
          .orderBy(desc(einvoiceExchangeDocuments.documentVersion))
          .limit(1)
      )[0];
  }
  if (!row) return null;
  // Partner ids and the archive link are set once, as soon as they are known.
  const patch: Partial<typeof einvoiceExchangeDocuments.$inferInsert> = {};
  if (!row.providerDocumentId && doc.providerMessageId && row.sourceSha256 === doc.xmlHash) {
    // One provider document belongs to one exchange row (unique index): a later revision that
    // the provider answers with the same id leaves the earlier row as its owner.
    const [taken] = await conn
      .select({ id: einvoiceExchangeDocuments.id })
      .from(einvoiceExchangeDocuments)
      .where(
        and(
          eq(einvoiceExchangeDocuments.provider, row.provider),
          eq(einvoiceExchangeDocuments.environment, row.environment),
          eq(einvoiceExchangeDocuments.direction, "outbound"),
          eq(einvoiceExchangeDocuments.providerDocumentId, doc.providerMessageId)
        )
      )
      .limit(1);
    if (!taken) patch.providerDocumentId = doc.providerMessageId;
  }
  if (!row.providerLegalEntityId) {
    const [entity] = await conn
      .select({ legalEntityId: einvoiceLegalEntities.legalEntityId })
      .from(einvoiceLegalEntities)
      .where(
        and(
          eq(einvoiceLegalEntities.companyId, companyId),
          eq(einvoiceLegalEntities.provider, row.provider),
          eq(einvoiceLegalEntities.environment, row.environment)
        )
      )
      .limit(1);
    if (entity?.legalEntityId) patch.providerLegalEntityId = entity.legalEntityId;
  }
  if (!row.sourceArchiveId) {
    const [archive] = await conn
      .select({ id: einvoiceArchive.id })
      .from(einvoiceArchive)
      .where(
        and(
          eq(einvoiceArchive.companyId, companyId),
          eq(einvoiceArchive.invoiceId, invoiceId),
          eq(einvoiceArchive.direction, "outbound"),
          eq(einvoiceArchive.sha256, row.sourceSha256)
        )
      )
      .limit(1);
    if (archive) patch.sourceArchiveId = archive.id;
  }
  if (Object.keys(patch).length > 0) {
    const [updated] = await conn
      .update(einvoiceExchangeDocuments)
      .set({ ...patch, updatedAt: now })
      .where(eq(einvoiceExchangeDocuments.id, row.id))
      .returning();
    if (updated) row = updated;
  }
  return row;
}

const AMBIGUOUS_DISPATCH_CODES = new Set([
  "TRANSPORT_ERROR",
  "ACUBE_UNAVAILABLE",
  "ACUBE_NO_DOCUMENT_ID",
]);
const VALIDATION_REFUSAL_CODES = new Set([
  "ACUBE_VALIDATION",
  "ACUBE_BAD_REQUEST",
  "EINVOICE_VALIDATION",
  // A fresh HTTP 409 is a refusal of the document, recorded as before it had its own code.
  "PROVIDER_CONFLICT",
]);

/**
 * Mirror a delivery / reporting change on the document into the four tracks. Never throws: the
 * legacy two-track write is the authority for the invoice; this is the evidence layer beside it.
 */
export async function mirrorTracksToExchange(
  companyId: string,
  invoiceId: string,
  patch: {
    delivery?: string;
    reporting?: string;
    providerStatus?: string | null;
    errorCode?: string | null;
  },
  meta: {
    source: "user" | "webhook" | "poll" | "job" | "system";
    providerEventId?: string | null;
    /** The provider's own time for the status it reported, when it gave one. */
    observedAt?: Date | null;
    now?: Date;
  },
  conn: EInvoiceDb = db
): Promise<void> {
  const context: EvidenceWriteContext = {
    companyId,
    invoiceId,
    operation: "mirror_tracks",
    providerStatus: patch.providerStatus ?? patch.delivery ?? patch.reporting ?? null,
    observedAt: meta.observedAt ?? null,
  };
  await isolated(conn, context, async (conn) => {
    const now = meta.now ?? new Date();
    const doc = await getEInvoiceDocument(companyId, invoiceId, conn);
    const ex = await ensureOutboundExchange(companyId, invoiceId, doc, conn, now);
    if (!ex) return;
    const local = meta.source === "webhook" || meta.source === "poll" ? meta.source : "local";
    const base = { exchangeId: ex.id, companyId, provider: ex.provider, now };

    if (patch.delivery === "queued") {
      await recordObservation(
        { ...base, track: "dispatch", source: "local", localState: "queued" },
        conn
      );
    } else if (
      patch.delivery === "needs_link" ||
      (patch.delivery === "delivery_failed" && AMBIGUOUS_DISPATCH_CODES.has(patch.errorCode ?? ""))
    ) {
      // The provider may or may not hold the document: unknown until a read-only lookup says.
      await recordObservation(
        {
          ...base,
          track: "dispatch",
          source: "local",
          localState: "unknown",
          raw: patch.errorCode,
        },
        conn
      );
    } else if (
      patch.delivery === "rejected" &&
      VALIDATION_REFUSAL_CODES.has(patch.errorCode ?? "")
    ) {
      await recordObservation(
        {
          ...base,
          track: "validation",
          source: "local",
          localState: "failed",
          raw: patch.errorCode,
        },
        conn
      );
      await recordObservation(
        { ...base, track: "dispatch", source: "local", localState: "failed", raw: patch.errorCode },
        conn
      );
    } else if (patch.delivery === "delivery_failed" && !patch.providerStatus) {
      await recordObservation(
        { ...base, track: "dispatch", source: "local", localState: "failed", raw: patch.errorCode },
        conn
      );
    }
    // We hold the provider's document id: the handover happened (the submit response carries it).
    if (
      doc?.providerMessageId &&
      ex.sourceSha256 === doc.xmlHash &&
      ex.dispatchState !== "handed_over"
    ) {
      const known = ex.providerDocumentId === doc.providerMessageId || !ex.providerDocumentId;
      if (known) {
        await recordObservation(
          {
            ...base,
            track: "dispatch",
            source: "local",
            localState: "handed_over",
            dedupeKey: `local:handed_over:${doc.providerMessageId}`,
          },
          conn
        );
      }
    }
    if (patch.providerStatus) {
      await recordObservation(
        {
          ...base,
          track: "buyer_delivery",
          source: local === "local" ? "poll" : local,
          raw: patch.providerStatus,
          observedAt: meta.observedAt ?? null,
          // Keyed on the provider document too: a resend answered with a new provider id repeats
          // the same word ("processed") and must still move the dispatch track.
          dedupeKey: `${doc?.providerMessageId ?? ex.providerDocumentId ?? "no-id"}|${meta.providerEventId ?? "state"}|${patch.providerStatus.trim().toLowerCase()}${meta.observedAt ? `|${meta.observedAt.toISOString()}` : ""}`,
        },
        conn
      );
    }
    if (patch.reporting) {
      const reportingState: Record<string, string> = {
        not_required: "not_required",
        pending: "pending",
        reported: "reported",
        report_failed: "failed",
      };
      const state = reportingState[patch.reporting];
      if (state && ex.reportingState !== state) {
        await recordObservation(
          { ...base, track: "reporting", source: "local", localState: state },
          conn
        );
      }
    }
  });
}

/** Validation outcome (here, before dispatch). Never throws. */
export async function mirrorValidationToExchange(
  companyId: string,
  invoiceId: string,
  valid: boolean,
  conn: EInvoiceDb = db
): Promise<void> {
  await isolated(conn, { companyId, invoiceId, operation: "mirror_validation" }, async (conn) => {
    const doc = await getEInvoiceDocument(companyId, invoiceId, conn);
    const ex = await ensureOutboundExchange(companyId, invoiceId, doc, conn);
    if (!ex) return;
    await recordObservation(
      {
        exchangeId: ex.id,
        companyId,
        track: "validation",
        source: "local",
        localState: valid ? "passed" : "failed",
      },
      conn
    );
  });
}

/** The inbound counterpart: one row per document received through the provider. */
export async function recordInboundExchange(args: {
  companyId: string;
  inboundDocumentId: string;
  provider: string;
  environment: string;
  providerDocumentId: string;
  providerLegalEntityId?: string | null;
  documentNumber: string;
  documentType: string | null;
  sha256: string;
  archiveId: string | null;
  supplierParticipantId: string | null;
  recipientParticipantId: string | null;
  referencedDocumentNumber: string | null;
  valid: boolean;
  now?: Date;
}): Promise<EInvoiceExchangeDocument | null> {
  const now = args.now ?? new Date();
  try {
    return await db.transaction(async (tx) => {
      await tx
        .insert(einvoiceExchangeDocuments)
        .values({
          companyId: args.companyId,
          direction: "inbound",
          provider: args.provider,
          environment: args.environment,
          inboundDocumentId: args.inboundDocumentId,
          documentNumber: args.documentNumber,
          documentType: args.documentType,
          referencedDocumentNumber: args.referencedDocumentNumber,
          providerDocumentId: args.providerDocumentId,
          providerLegalEntityId: args.providerLegalEntityId ?? null,
          supplierParticipantId: args.supplierParticipantId,
          recipientParticipantId: args.recipientParticipantId,
          sourceSha256: args.sha256,
          sourceArchiveId: args.archiveId,
          validationState: args.valid ? "passed" : "failed",
          validationAt: now,
          dispatchState: "handed_over",
          dispatchAt: now,
          buyerDeliveryState: "received",
          buyerDeliveryAt: now,
          reportingState: "not_required",
          reportingAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing();
      const [row] = await tx
        .select()
        .from(einvoiceExchangeDocuments)
        .where(eq(einvoiceExchangeDocuments.inboundDocumentId, args.inboundDocumentId))
        .limit(1);
      if (row && row.companyId !== args.companyId) return null;
      if (row) {
        await tx
          .insert(einvoiceExchangeObservations)
          .values({
            companyId: args.companyId,
            exchangeDocumentId: row.id,
            track: "buyer_delivery",
            rawStatus: "received",
            state: "received",
            meaning: "local",
            source: "local",
            recordedAt: now,
            dedupeKey: `inbound:received:${args.providerDocumentId}`,
          })
          .onConflictDoNothing();
      }
      return row ?? null;
    });
  } catch (err) {
    missedWrites++;
    log.error(
      {
        err: (err as Error).message,
        companyId: args.companyId,
        inboundDocumentId: args.inboundDocumentId,
      },
      "inbound exchange evidence write failed; a missed-observation marker was recorded"
    );
    await recordMissedObservation(
      db,
      {
        companyId: args.companyId,
        inboundDocumentId: args.inboundDocumentId,
        operation: "inbound_exchange",
        providerStatus: "received",
      },
      (err as Error).message
    );
    return null;
  }
}

/** What the UI and the API show: each track beside the others, never merged. */
export interface ExchangeTrackView {
  state: string;
  raw: string | null;
  observedAt: Date | null;
  recordedAt: Date | null;
}

export function exchangeTracksView(
  row: EInvoiceExchangeDocument
): Record<ExchangeTrack, ExchangeTrackView> {
  const pick = (track: ExchangeTrack): ExchangeTrackView => {
    const c = COLUMNS[track];
    return {
      state: row[c.state] as string,
      raw: row[c.raw] as string | null,
      observedAt: row[c.observedAt] as Date | null,
      recordedAt: row[c.at] as Date | null,
    };
  };
  return {
    validation: pick("validation"),
    dispatch: pick("dispatch"),
    buyer_delivery: pick("buyer_delivery"),
    reporting: pick("reporting"),
  };
}

/**
 * True when delivery went well but the tax outcome is not evidenced. The two are separate
 * facts: this is how a pending or unknown tax report stays visible beside a delivered document.
 */
export function taxOutcomeUnconfirmed(row: EInvoiceExchangeDocument): boolean {
  const delivered = row.buyerDeliveryState === "received" || row.buyerDeliveryState === "accepted";
  return delivered && (row.reportingState === "pending" || row.reportingState === "unknown");
}
