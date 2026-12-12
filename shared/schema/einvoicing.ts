// UAE e-invoicing (PINT AE / ASP) (W4-C).
// Part of the shared/schema.ts barrel (R20-09); import from "@shared/schema".

import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  date as pgDate,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { companies } from "./companies";
import { customerContacts } from "./contacts";

// ===========================
// W4-C (migration 0102): UAE e-invoicing (PINT AE / ASP)
// ===========================

/** Per-invoice e-invoice state: validation, ASP lifecycle, retries. */
export const einvoiceDocuments = pgTable(
  "einvoice_documents",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    invoiceId: uuid("invoice_id").notNull(),
    status: text("status").notNull().default("generated"),
    documentType: text("document_type"),
    uuid: text("uuid"),
    xmlHash: text("xml_hash"),
    validation: jsonb("validation"),
    validatedAt: timestamp("validated_at"),
    provider: text("provider"),
    providerMessageId: text("provider_message_id"),
    attempts: integer("attempts").notNull().default(0),
    nextRetryAt: timestamp("next_retry_at"),
    lastError: text("last_error"),
    rejectionReasons: jsonb("rejection_reasons"),
    clearedAt: timestamp("cleared_at"),
    // E1 (migration 0116): two-track status. Delivery to the buyer over Peppol and FTA tax
    // reporting move independently (server/services/einvoice/tracks.ts).
    deliveryStatus: text("delivery_status"),
    deliveryStatusAt: timestamp("delivery_status_at"),
    reportingStatus: text("reporting_status"),
    reportingStatusAt: timestamp("reporting_status_at"),
    reportBy: pgDate("report_by"),
    providerStatus: text("provider_status"),
    lastErrorCode: text("last_error_code"),
    submittedAt: timestamp("submitted_at"),
    deliveredAt: timestamp("delivered_at"),
    reportedAt: timestamp("reported_at"),
    /** Set while one request is handing the document to the ASP (double-submit guard). */
    submitClaimedAt: timestamp("submit_claimed_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => ({
    invoiceUnique: unique("einvoice_documents_invoice_unique").on(table.invoiceId),
    providerMessageIdx: index("idx_einvoice_documents_provider_message").on(
      table.provider,
      table.providerMessageId
    ),
    companyStatusIdx: index("idx_einvoice_documents_company_status").on(
      table.companyId,
      table.status
    ),
    retryIdx: index("idx_einvoice_documents_retry").on(table.nextRetryAt),
  })
);
export type EInvoiceDocument = typeof einvoiceDocuments.$inferSelect;

/** E1 (migration 0116): per-invoice e-invoice history (status drawer). */
export const einvoiceDocumentEvents = pgTable(
  "einvoice_document_events",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    invoiceId: uuid("invoice_id").notNull(),
    track: text("track").notNull(), // validation | delivery | reporting
    fromStatus: text("from_status"),
    toStatus: text("to_status").notNull(),
    provider: text("provider"),
    providerStatus: text("provider_status"),
    code: text("code"),
    message: text("message"),
    source: text("source").notNull().default("system"), // user | webhook | poll | job | system
    providerEventId: text("provider_event_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => ({
    invoiceIdx: index("idx_einvoice_document_events_invoice").on(
      table.companyId,
      table.invoiceId,
      table.createdAt
    ),
  })
);
export type EInvoiceDocumentEvent = typeof einvoiceDocumentEvents.$inferSelect;

/**
 * E1 (migration 0116): durable inbox for ASP webhooks and poll results. Stored first (unique per
 * provider event id), processed by the "einvoice.providerEvents" job with backoff.
 */
export const einvoiceProviderEvents = pgTable(
  "einvoice_provider_events",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    provider: text("provider").notNull(),
    environment: text("environment").notNull(),
    eventId: text("event_id").notNull(),
    eventType: text("event_type").notNull(),
    companyId: uuid("company_id"),
    payload: jsonb("payload").notNull(),
    status: text("status").notNull().default("pending"), // pending | processing | processed | ignored | dead
    /** Claims, including waits (it is also the optimistic claim token). */
    attempts: integer("attempts").notNull().default(0),
    /** Real failures only (a wait for onboarding or configuration never counts); dead-letters on these. */
    failures: integer("failures").notNull().default(0),
    /** A legacy inbound receipt being rechecked; survives dead-lettering and requeue. */
    legacyRecheck: boolean("legacy_recheck").notNull().default(false),
    nextAttemptAt: timestamp("next_attempt_at").defaultNow().notNull(),
    lockedUntil: timestamp("locked_until"),
    lastError: text("last_error"),
    receivedAt: timestamp("received_at").defaultNow().notNull(),
    processedAt: timestamp("processed_at"),
  },
  (table) => ({
    eventUnique: uniqueIndex("uq_einvoice_provider_events_event").on(
      table.provider,
      table.environment,
      table.eventId
    ),
    dueIdx: index("idx_einvoice_provider_events_due").on(table.status, table.nextAttemptAt),
  })
);
export type EInvoiceProviderEvent = typeof einvoiceProviderEvents.$inferSelect;

/**
 * E1 (migration 0116): a company's legal entity at the ASP (A-Cube), linked
 * through EmaraTax. One row per company / provider / environment.
 */
export const einvoiceLegalEntities = pgTable(
  "einvoice_legal_entities",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    environment: text("environment").notNull(),
    legalEntityId: text("legal_entity_id"),
    tin: text("tin").notNull(),
    status: text("status").notNull().default("reserved"), // reserved | pending | active | inactive
    nameEn: text("name_en"),
    nameAr: text("name_ar"),
    vatTrn: text("vat_trn"),
    capabilities: jsonb("capabilities"),
    peppolAddress: text("peppol_address"),
    approver: text("approver"), // me | someone_else
    approverEmail: text("approver_email"),
    lastAction: text("last_action"), // LINK | REVERIFY | DELINK | SYNC
    lastError: text("last_error"),
    reservationExpiresAt: timestamp("reservation_expires_at"),
    smpSyncAt: timestamp("smp_sync_at"),
    registrySyncAt: timestamp("registry_sync_at"),
    lastSyncAt: timestamp("last_sync_at"),
    activatedAt: timestamp("activated_at"),
    /**
     * E2 (migration 0117): provider-specific onboarding details that have no column of their own
     * (source name/version, branch id, mapping readiness). Provider-neutral jsonb.
     */
    providerDetails: jsonb("provider_details"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => ({
    companyUnique: uniqueIndex("uq_einvoice_legal_entities_company").on(
      table.companyId,
      table.provider,
      table.environment
    ),
    entityIdx: index("idx_einvoice_legal_entities_entity").on(table.provider, table.legalEntityId),
    tinIdx: index("idx_einvoice_legal_entities_tin").on(table.provider, table.tin),
  })
);
export type EInvoiceLegalEntity = typeof einvoiceLegalEntities.$inferSelect;

/**
 * Five-year archive of submitted / cleared / received XML. Rows are immutable:
 * a trigger (migration 0102) rejects UPDATE and DELETE.
 */
export const einvoiceArchive = pgTable(
  "einvoice_archive",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "restrict" }),
    invoiceId: uuid("invoice_id"),
    direction: text("direction").notNull(), // outbound | inbound
    kind: text("kind").notNull(), // submitted | cleared | received
    documentNumber: text("document_number").notNull(),
    documentType: text("document_type"),
    uuid: text("uuid"),
    xml: text("xml").notNull(),
    sha256: text("sha256").notNull(),
    provider: text("provider"),
    providerMessageId: text("provider_message_id"),
    retainUntil: pgDate("retain_until").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => ({
    contentUnique: unique("einvoice_archive_content_unique").on(
      table.companyId,
      table.direction,
      table.kind,
      table.sha256
    ),
    companyCreatedIdx: index("idx_einvoice_archive_company_created").on(
      table.companyId,
      table.createdAt
    ),
  })
);
export type EInvoiceArchiveRow = typeof einvoiceArchive.$inferSelect;

/** Supplier e-invoices received through the ASP (inbound webhook). */
export const einvoiceInboundDocuments = pgTable(
  "einvoice_inbound_documents",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    supplierKey: text("supplier_key").notNull().default(""),
    supplierName: text("supplier_name"),
    supplierTrn: text("supplier_trn"),
    documentNumber: text("document_number").notNull(),
    documentType: text("document_type"),
    uuid: text("uuid"),
    sha256: text("sha256").notNull(),
    validation: jsonb("validation"),
    // received | bill_created | credit_created (S2: vendor debit note) | invalid | failed
    status: text("status").notNull().default("received"),
    billId: uuid("bill_id"),
    debitNoteId: uuid("debit_note_id"),
    archiveId: uuid("archive_id"),
    error: text("error"),
    /** The supplier's endpoint was missing or in a TRN-equivalent form. Returned by the inbound list API; no screen renders it yet. */
    participantFlag: text("participant_flag"),
    receivedAt: timestamp("received_at").defaultNow().notNull(),
  },
  (table) => ({
    duplicateUnique: unique("einvoice_inbound_duplicate_unique").on(
      table.companyId,
      table.supplierKey,
      table.documentNumber
    ),
  })
);
export type EInvoiceInboundDocument = typeof einvoiceInboundDocuments.$inferSelect;

/** Buyer Peppol participant ids (BT-49) keyed by customer contact. */
export const einvoiceBuyerEndpoints = pgTable(
  "einvoice_buyer_endpoints",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    contactId: uuid("contact_id").notNull(),
    participantId: text("participant_id"),
    scheme: text("scheme"),
    legalId: text("legal_id"),
    legalIdType: text("legal_id_type"),
    legalAuthority: text("legal_authority"),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => ({
    contactUnique: unique("einvoice_buyer_endpoints_contact_unique").on(
      table.companyId,
      table.contactId
    ),
  })
);
export type EInvoiceBuyerEndpoint = typeof einvoiceBuyerEndpoints.$inferSelect;

/**
 * WQ5 (0128): single-purpose, expiring, revocable links for whoever approves the partner in
 * EmaraTax. Only the SHA-256 of the token is stored; the page shows the company's display name
 * and the steps, nothing else.
 */
export const einvoiceApproverLinks = pgTable(
  "einvoice_approver_links",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    approverName: text("approver_name"),
    approverEmail: text("approver_email"),
    createdBy: uuid("created_by"),
    expiresAt: timestamp("expires_at").notNull(),
    revokedAt: timestamp("revoked_at"),
    completedAt: timestamp("completed_at"),
    lastViewedAt: timestamp("last_viewed_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => ({
    tokenUnique: uniqueIndex("einvoice_approver_links_token_unique").on(table.tokenHash),
    companyIdx: index("idx_einvoice_approver_links_company").on(table.companyId),
  })
);
export type EInvoiceApproverLink = typeof einvoiceApproverLinks.$inferSelect;

/**
 * 0185 (#478): effective-dated evidence of registered VAT tax-group membership. `contactId` NULL
 * is the company (the seller) itself, otherwise a contact (the buyer). Two parties are in the same
 * group when both have a row for the same `groupTrn` covering the supply day (inclusive dates;
 * `effectiveTo` NULL is open). Ministerial Decision 197/2026 Art 2 then lifts the reporting
 * obligation for the exclusion window. Ending a membership sets `effectiveTo`; rows are not deleted.
 */
export const einvoiceTaxGroupMemberships = pgTable(
  "einvoice_tax_group_memberships",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    contactId: uuid("contact_id").references(() => customerContacts.id, { onDelete: "cascade" }),
    groupTrn: text("group_trn").notNull(),
    effectiveFrom: pgDate("effective_from").notNull(),
    effectiveTo: pgDate("effective_to"),
    evidenceRef: text("evidence_ref").notNull(),
    createdBy: uuid("created_by"),
    endedBy: uuid("ended_by"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => ({
    companyIdx: index("idx_einvoice_tax_group_memberships_company").on(
      table.companyId,
      table.contactId
    ),
  })
);
export type EInvoiceTaxGroupMembership = typeof einvoiceTaxGroupMemberships.$inferSelect;

/**
 * 0090: per-company e-invoicing partner appointment. The app resells e-invoicing
 * through an MoF-accredited ASP; each client must accept the partner terms and
 * appoint the partner in EmaraTax before invoices are submitted.
 * One row per company + provider; unique on (company_id, provider).
 */
export const einvoiceAspAppointments = pgTable(
  "einvoice_asp_appointments",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    termsVersion: text("terms_version").notNull(),
    termsAcceptedAt: timestamp("terms_accepted_at").notNull(),
    termsAcceptedBy: uuid("terms_accepted_by"),
    emarataxConfirmedAt: timestamp("emaratax_confirmed_at"),
    emarataxConfirmedBy: uuid("emaratax_confirmed_by"),
    revokedAt: timestamp("revoked_at"),
    revokedBy: uuid("revoked_by"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => ({
    companyProviderUnique: unique("einvoice_asp_appointments_company_provider_unique").on(
      table.companyId,
      table.provider
    ),
  })
);
export type EInvoiceAspAppointment = typeof einvoiceAspAppointments.$inferSelect;

// ===========================
// A2 (migration 0169): A-Cube exchange evidence
// ===========================

/** Per-legal-entity onboarding lifecycle (e-invoicing partner). */
export const EINVOICE_LIFECYCLE_STATES = [
  "onboarding_requested",
  "identity_checked",
  "partner_linked",
  "sandbox_verified",
  "production_enabled",
  "suspended",
] as const;
export type EInvoiceLifecycleState = (typeof EINVOICE_LIFECYCLE_STATES)[number];

/** Append-only history: the latest row for a company / provider / environment is its state. */
export const einvoiceLifecycleEvents = pgTable(
  "einvoice_lifecycle_events",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity().notNull(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    environment: text("environment").notNull(),
    fromState: text("from_state"),
    toState: text("to_state").notNull(),
    actorUserId: uuid("actor_user_id"),
    actorLabel: text("actor_label"),
    reason: text("reason").notNull(),
    evidence: jsonb("evidence"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => ({
    seqUnique: unique("einvoice_lifecycle_seq_unique").on(table.seq),
    entityIdx: index("idx_einvoice_lifecycle_entity").on(
      table.companyId,
      table.provider,
      table.environment,
      table.seq
    ),
  })
);
export type EInvoiceLifecycleEvent = typeof einvoiceLifecycleEvents.$inferSelect;

export const EINVOICE_EXCHANGE_TRACKS = [
  "validation",
  "dispatch",
  "buyer_delivery",
  "reporting",
] as const;
export type EInvoiceExchangeTrack = (typeof EINVOICE_EXCHANGE_TRACKS)[number];

/**
 * One row per outbound document revision or inbound document. Identity, participant ids, partner
 * ids and the source hash never change once set (database trigger); the source bytes live in the
 * immutable einvoice_archive row it points at. The four tracks move independently, each with the
 * provider's raw status word, the time the provider says it happened and the time we recorded it.
 */
export const einvoiceExchangeDocuments = pgTable(
  "einvoice_exchange_documents",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    direction: text("direction").notNull(), // outbound | inbound
    provider: text("provider").notNull(),
    environment: text("environment").notNull(),
    invoiceId: uuid("invoice_id"),
    inboundDocumentId: uuid("inbound_document_id"),
    documentNumber: text("document_number").notNull(),
    documentType: text("document_type"),
    documentVersion: integer("document_version").notNull().default(1),
    /** The invoice a credit note refers to (BillingReference), when the document is a credit. */
    referencedDocumentNumber: text("referenced_document_number"),
    providerDocumentId: text("provider_document_id"),
    providerLegalEntityId: text("provider_legal_entity_id"),
    supplierParticipantId: text("supplier_participant_id"),
    recipientParticipantId: text("recipient_participant_id"),
    sourceSha256: text("source_sha256").notNull(),
    sourceArchiveId: uuid("source_archive_id").references(() => einvoiceArchive.id),
    validationState: text("validation_state").notNull().default("pending"),
    validationRaw: text("validation_raw"),
    validationObservedAt: timestamp("validation_observed_at"),
    validationAt: timestamp("validation_at"),
    dispatchState: text("dispatch_state").notNull().default("not_sent"),
    dispatchRaw: text("dispatch_raw"),
    dispatchObservedAt: timestamp("dispatch_observed_at"),
    dispatchAt: timestamp("dispatch_at"),
    buyerDeliveryState: text("buyer_delivery_state").notNull().default("pending"),
    buyerDeliveryRaw: text("buyer_delivery_raw"),
    buyerDeliveryObservedAt: timestamp("buyer_delivery_observed_at"),
    buyerDeliveryAt: timestamp("buyer_delivery_at"),
    reportingState: text("reporting_state").notNull().default("pending"),
    reportingRaw: text("reporting_raw"),
    reportingObservedAt: timestamp("reporting_observed_at"),
    reportingAt: timestamp("reporting_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => ({
    outboundVersionUnique: uniqueIndex("uq_einvoice_exchange_outbound_version")
      .on(table.companyId, table.invoiceId, table.documentVersion)
      .where(sql`invoice_id IS NOT NULL`),
    providerDocumentUnique: uniqueIndex("uq_einvoice_exchange_provider_document")
      .on(table.provider, table.environment, table.direction, table.providerDocumentId)
      .where(sql`provider_document_id IS NOT NULL`),
    inboundDocumentUnique: uniqueIndex("uq_einvoice_exchange_inbound_document")
      .on(table.inboundDocumentId)
      .where(sql`inbound_document_id IS NOT NULL`),
    companyIdx: index("idx_einvoice_exchange_company").on(
      table.companyId,
      table.direction,
      table.createdAt
    ),
  })
);
export type EInvoiceExchangeDocument = typeof einvoiceExchangeDocuments.$inferSelect;

/** Append-only log of every status word observed for an exchange document, in arrival order. */
export const einvoiceExchangeObservations = pgTable(
  "einvoice_exchange_observations",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    exchangeDocumentId: uuid("exchange_document_id")
      .notNull()
      .references(() => einvoiceExchangeDocuments.id, { onDelete: "cascade" }),
    track: text("track").notNull(),
    rawStatus: text("raw_status"),
    state: text("state").notNull(), // the mapped state, or "unmapped"
    meaning: text("meaning").notNull(), // partner_documented | unconfirmed | local
    source: text("source").notNull(), // webhook | poll | local | user
    observedAt: timestamp("observed_at"),
    recordedAt: timestamp("recorded_at").defaultNow().notNull(),
    /** false when an older observation arrived after a newer one: kept as evidence, not applied. */
    applied: boolean("applied").notNull().default(true),
    dedupeKey: text("dedupe_key").notNull(),
    note: text("note"),
  },
  (table) => ({
    dedupe: unique("einvoice_exchange_observation_dedupe").on(
      table.exchangeDocumentId,
      table.track,
      table.dedupeKey
    ),
    documentIdx: index("idx_einvoice_exchange_observations_doc").on(
      table.exchangeDocumentId,
      table.recordedAt
    ),
  })
);
export type EInvoiceExchangeObservation = typeof einvoiceExchangeObservations.$inferSelect;

/**
 * A provider observation this application could not record on the exchange evidence (the write
 * failed). Marker rows only: nothing reads them yet (no reconcile job or screen exists). An
 * operator finds them with `reconciledAt IS NULL` and re-reads the provider by hand; a later
 * reconcile can use the same query.
 */
export const einvoiceExchangeMissedObservations = pgTable(
  "einvoice_exchange_missed_observations",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    invoiceId: uuid("invoice_id"),
    inboundDocumentId: uuid("inbound_document_id"),
    operation: text("operation").notNull(),
    providerStatus: text("provider_status"),
    observedAt: timestamp("observed_at"),
    error: text("error"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    reconciledAt: timestamp("reconciled_at"),
  },
  (table) => ({
    openIdx: index("idx_einvoice_exchange_missed_open").on(table.companyId, table.reconciledAt),
  })
);
export type EInvoiceExchangeMissedObservation =
  typeof einvoiceExchangeMissedObservations.$inferSelect;
