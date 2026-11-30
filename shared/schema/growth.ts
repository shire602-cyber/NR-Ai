// Growth system: paid-activation ledger (C2).
// Part of the shared/schema.ts barrel; import from "@shared/schema".
//
// growth_entity_events is append-only evidence (a DB trigger rejects UPDATE; replays are absorbed by
// the UNIQUE idempotency_key). growth_entity_activations holds at most one row per legal entity
// (company id), written transactionally by server/services/growth/activation-ledger.ts.

import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { companies } from "./companies";
import { users } from "./users";
import { firms } from "./firms";

export const growthEntityEvents = pgTable(
  "growth_entity_events",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    /** Business idempotency key, e.g. `payment_cleared:stripe:<invoice id>`. */
    idempotencyKey: text("idempotency_key").notNull(),
    /** payment_cleared | first_eligible_action | payment_refunded | entity_lost | entity_reactivated | correction | trial_started | sandbox_activity | staff_demo | imported_history */
    eventType: text("event_type").notNull(),
    /** Legal entity = company id (never email). */
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    firmId: uuid("firm_id").references(() => firms.id, { onDelete: "set null" }),
    source: text("source").notNull(),
    sourceRef: text("source_ref"),
    occurredAt: timestamp("occurred_at").notNull(),
    receivedAt: timestamp("received_at").defaultNow().notNull(),
    actor: text("actor"),
    correlationId: text("correlation_id"),
    schemaVersion: integer("schema_version").notNull().default(1),
    environment: text("environment").notNull().default("production"),
    /** Integer fils for payment / refund evidence (0160). */
    amountFils: bigint("amount_fils", { mode: "number" }),
    /** Free-text reason for admin corrections and refunds (0160). */
    reason: text("reason"),
  },
  (table) => ({
    keyUnique: uniqueIndex("uniq_growth_entity_events_key").on(table.idempotencyKey),
    companyIdx: index("idx_growth_entity_events_company").on(table.companyId, table.eventType),
  })
);
export type GrowthEntityEvent = typeof growthEntityEvents.$inferSelect;

/** Frozen opening universe: existing NR customers at the 30 Nov 2026 23:59:59 Asia/Dubai cut-off. */
export const growthBaselineEntities = pgTable("growth_baseline_entities", {
  companyId: uuid("company_id")
    .primaryKey()
    .references(() => companies.id, { onDelete: "cascade" }),
  frozenAt: timestamp("frozen_at").defaultNow().notNull(),
});

export const growthEntityActivations = pgTable(
  "growth_entity_activations",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    firmId: uuid("firm_id").references(() => firms.id, { onDelete: "set null" }),
    paymentEventId: uuid("payment_event_id")
      .notNull()
      .references(() => growthEntityEvents.id),
    actionEventId: uuid("action_event_id")
      .notNull()
      .references(() => growthEntityEvents.id),
    /** Later of the two evidence events' occurred_at. */
    activatedAt: timestamp("activated_at").notNull(),
    /** new | adoption */
    cohort: text("cohort").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    /** active | lost | reversed | excluded: current state derived from the event ledger (0160). */
    status: text("status").notNull().default("active"),
    statusChangedAt: timestamp("status_changed_at"),
    statusReason: text("status_reason"),
  },
  (table) => ({
    companyUnique: uniqueIndex("uniq_growth_entity_activations_company").on(table.companyId),
    activatedIdx: index("idx_growth_entity_activations_activated").on(table.activatedAt),
  })
);
export type GrowthEntityActivation = typeof growthEntityActivations.$inferSelect;

/**
 * Growth classification per company (0160). Absent row = production. A non-production company
 * (staff_demo | sandbox | internal_test) never activates and never counts; the customer's company
 * and billing rows are untouched. who/when are recorded here and in the audit log.
 */
export const growthCompanyClassifications = pgTable(
  "growth_company_classifications",
  {
    companyId: uuid("company_id")
      .primaryKey()
      .references(() => companies.id, { onDelete: "cascade" }),
    /** production | staff_demo | sandbox | internal_test */
    classification: text("classification").notNull(),
    previousClassification: text("previous_classification"),
    reason: text("reason"),
    setBy: uuid("set_by").references(() => users.id, { onDelete: "set null" }),
    setAt: timestamp("set_at").defaultNow().notNull(),
  },
  (table) => ({
    classIdx: index("idx_growth_company_classifications_class").on(table.classification),
  })
);
export type GrowthCompanyClassification = typeof growthCompanyClassifications.$inferSelect;

// ===========================
// C1: prospect capture, attribution, dedupe and pipeline
// ===========================
// NR's own commercial pipeline. firm_leads is NR-firm-workspace-specific (one row per firm user, NRA
// lead stages) and is the wrong shape here: no legal-entity identity, no source attribution, no
// touches. The prospect is a legal entity (never an email); contacts and touches hang off it.

export const growthProspects = pgTable(
  "growth_prospects",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    legalName: text("legal_name").notNull(),
    legalNameNormalized: text("legal_name_normalized").notNull(),
    jurisdiction: text("jurisdiction"),
    jurisdictionNormalized: text("jurisdiction_normalized"),
    licenceId: text("licence_id"),
    licenceIdNormalized: text("licence_id_normalized"),
    trn: text("trn"),
    /** en | ar */
    language: text("language").notNull().default("en"),
    currentSoftware: text("current_software"),
    sizeBand: text("size_band"),
    /** First-arriving channel. Immutable once set (DB trigger) and preserved through merges. */
    originalSource: text("original_source").notNull(),
    partnerFirmId: uuid("partner_firm_id").references(() => firms.id, { onDelete: "set null" }),
    partnerRef: text("partner_ref"),
    ownerUserId: uuid("owner_user_id").references(() => users.id, { onDelete: "set null" }),
    nextAction: text("next_action"),
    /** Calendar date YYYY-MM-DD (Asia/Dubai). */
    nextActionDue: text("next_action_due"),
    /** new | qualified | demo_held | scoped | accepted | payment_cleared | activated | lost */
    stage: text("stage").notNull().default("new"),
    lossReason: text("loss_reason"),
    /** none | opted_in | opted_out */
    consentState: text("consent_state").notNull().default("none"),
    suppressedAt: timestamp("suppressed_at"),
    /** Link to the customer company once converted. Grants no company access. */
    linkedCompanyId: uuid("linked_company_id").references(() => companies.id, {
      onDelete: "set null",
    }),
    /** Set when this prospect was merged into another (it then stays as history only). */
    mergedIntoId: uuid("merged_into_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => ({
    nameIdx: index("idx_growth_prospects_name").on(table.legalNameNormalized),
    stageIdx: index("idx_growth_prospects_stage").on(table.stage),
    ownerIdx: index("idx_growth_prospects_owner").on(table.ownerUserId),
    dueIdx: index("idx_growth_prospects_due").on(table.nextActionDue),
  })
);
export type GrowthProspect = typeof growthProspects.$inferSelect;

export const growthProspectContacts = pgTable(
  "growth_prospect_contacts",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    prospectId: uuid("prospect_id")
      .notNull()
      .references(() => growthProspects.id),
    fullName: text("full_name"),
    email: text("email"),
    emailNormalized: text("email_normalized"),
    phone: text("phone"),
    phoneNormalized: text("phone_normalized"),
    role: text("role"),
    language: text("language"),
    /** none | opted_in | opted_out */
    consentState: text("consent_state").notNull().default("none"),
    consentAt: timestamp("consent_at"),
    consentSource: text("consent_source"),
    suppressedAt: timestamp("suppressed_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => ({
    prospectIdx: index("idx_growth_prospect_contacts_prospect").on(table.prospectId),
    emailIdx: index("idx_growth_prospect_contacts_email").on(table.emailNormalized),
  })
);
export type GrowthProspectContact = typeof growthProspectContacts.$inferSelect;

export const growthProspectTouches = pgTable(
  "growth_prospect_touches",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    prospectId: uuid("prospect_id")
      .notNull()
      .references(() => growthProspects.id),
    /** The prospect this touch first landed on (never changes; prospect_id moves on merge). */
    ingestedProspectId: uuid("ingested_prospect_id").notNull(),
    contactId: uuid("contact_id").references(() => growthProspectContacts.id),
    /** abc_crm | nr_referral | practice_referral | funnelloop | inbound_form | direct | csv_import */
    source: text("source").notNull(),
    externalId: text("external_id").notNull(),
    receivedAt: timestamp("received_at").notNull(),
    payloadHash: text("payload_hash").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>(),
    /** true for the touch that set the prospect's original source; assists are false. */
    isPrimary: boolean("is_primary").notNull().default(false),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => ({
    sourceExternalUnique: uniqueIndex("uniq_growth_prospect_touches_source_external").on(
      table.source,
      table.externalId
    ),
    prospectIdx: index("idx_growth_prospect_touches_prospect").on(table.prospectId),
  })
);
export type GrowthProspectTouch = typeof growthProspectTouches.$inferSelect;

/** Append-only stage transitions (a DB trigger rejects UPDATE and DELETE). */
export const growthProspectStageHistory = pgTable(
  "growth_prospect_stage_history",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    prospectId: uuid("prospect_id")
      .notNull()
      .references(() => growthProspects.id),
    fromStage: text("from_stage"),
    toStage: text("to_stage").notNull(),
    reason: text("reason"),
    /** True when the C2 ledger (not a person) moved the stage. */
    derived: boolean("derived").notNull().default(false),
    actorUserId: uuid("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    occurredAt: timestamp("occurred_at").defaultNow().notNull(),
  },
  (table) => ({
    prospectIdx: index("idx_growth_prospect_stage_history_prospect").on(
      table.prospectId,
      table.occurredAt
    ),
  })
);
export type GrowthProspectStageHistory = typeof growthProspectStageHistory.$inferSelect;

export const growthProspectReviews = pgTable(
  "growth_prospect_reviews",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    /** Ordered pair: prospect_id < candidate_prospect_id (text order), so a pair queues once. */
    prospectId: uuid("prospect_id")
      .notNull()
      .references(() => growthProspects.id),
    candidateProspectId: uuid("candidate_prospect_id")
      .notNull()
      .references(() => growthProspects.id),
    /** name_only | fuzzy | strong_key_conflict | key_mismatch */
    matchKind: text("match_kind").notNull(),
    score: integer("score").notNull().default(0),
    /** open | merged | kept_separate | superseded */
    status: text("status").notNull().default("open"),
    note: text("note"),
    resolvedBy: uuid("resolved_by").references(() => users.id, { onDelete: "set null" }),
    resolvedAt: timestamp("resolved_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => ({
    pairUnique: uniqueIndex("uniq_growth_prospect_reviews_pair").on(
      table.prospectId,
      table.candidateProspectId
    ),
    statusIdx: index("idx_growth_prospect_reviews_status").on(table.status),
  })
);
export type GrowthProspectReview = typeof growthProspectReviews.$inferSelect;

/** Append-only opt-outs. Keyed by contact and/or prospect plus the normalised email/phone. */
export const growthSuppressions = pgTable(
  "growth_suppressions",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    contactId: uuid("contact_id").references(() => growthProspectContacts.id),
    prospectId: uuid("prospect_id").references(() => growthProspects.id),
    emailNormalized: text("email_normalized"),
    phoneNormalized: text("phone_normalized"),
    /** all: every channel and campaign (the only scope in slice 1). */
    scope: text("scope").notNull().default("all"),
    reason: text("reason"),
    source: text("source").notNull(),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => ({
    contactIdx: index("idx_growth_suppressions_contact").on(table.contactId),
    prospectIdx: index("idx_growth_suppressions_prospect").on(table.prospectId),
    emailIdx: index("idx_growth_suppressions_email").on(table.emailNormalized),
  })
);
export type GrowthSuppression = typeof growthSuppressions.$inferSelect;

export const growthSyncCursors = pgTable(
  "growth_sync_cursors",
  {
    adapter: text("adapter").notNull(),
    scope: text("scope").notNull().default("default"),
    cursor: text("cursor"),
    checkpointAt: timestamp("checkpoint_at").defaultNow().notNull(),
    lastRunStats: jsonb("last_run_stats").$type<Record<string, unknown>>(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.adapter, table.scope] }),
  })
);

export const growthSyncFailures = pgTable(
  "growth_sync_failures",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    adapter: text("adapter").notNull(),
    source: text("source").notNull(),
    externalId: text("external_id").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    errorCode: text("error_code").notNull(),
    errorMessage: text("error_message"),
    /** Automatic attempts so far (capped backoff, then dead). */
    attempts: integer("attempts").notNull().default(1),
    nextAttemptAt: timestamp("next_attempt_at"),
    /** pending | resolved | dead */
    status: text("status").notNull().default("pending"),
    /** Manual replay is allowed once; set when it is used. */
    replayedAt: timestamp("replayed_at"),
    replayedBy: uuid("replayed_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => ({
    eventUnique: uniqueIndex("uniq_growth_sync_failures_event").on(
      table.adapter,
      table.source,
      table.externalId
    ),
    statusIdx: index("idx_growth_sync_failures_status").on(table.status),
  })
);
export type GrowthSyncFailure = typeof growthSyncFailures.$inferSelect;

// ─── C4: founder growth dashboard inputs ───────────────────────────────────────────────────────
// Plan versions are immutable (DB triggers reject UPDATE/DELETE, migration 0164): a revision is a
// new version, never an overwrite. No prices or AED amounts live in these tables.

/** One immutable plan version. label = original_budget | revised_forecast; version counts per label. */
export const growthPlanVersions = pgTable(
  "growth_plan_versions",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    label: text("label").notNull(),
    version: integer("version").notNull(),
    note: text("note"),
    createdBy: uuid("created_by"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => ({
    labelVersionUnique: uniqueIndex("uniq_growth_plan_versions_label_version").on(
      table.label,
      table.version
    ),
  })
);
export type GrowthPlanVersion = typeof growthPlanVersions.$inferSelect;

/** Monthly gross target per channel plus the loss budget (channel `all` = loss not split by channel). */
export const growthPlanTargets = pgTable(
  "growth_plan_targets",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    planVersionId: uuid("plan_version_id")
      .notNull()
      .references(() => growthPlanVersions.id),
    /** Denormalised copy of the version label (original_budget | revised_forecast). */
    planLabel: text("plan_label").notNull(),
    /** YYYY-MM (Asia/Dubai calendar month). */
    month: text("month").notNull(),
    /** partner | abc_nr | direct | inbound | all */
    channel: text("channel").notNull(),
    grossTarget: integer("gross_target").notNull().default(0),
    lossBudget: integer("loss_budget").notNull().default(0),
    createdBy: uuid("created_by"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => ({
    cellUnique: uniqueIndex("uniq_growth_plan_targets_cell").on(
      table.planVersionId,
      table.month,
      table.channel
    ),
    monthIdx: index("idx_growth_plan_targets_month").on(table.planLabel, table.month),
  })
);
export type GrowthPlanTarget = typeof growthPlanTargets.$inferSelect;

/** Optional per-month available staff hours for a plan version (no row = not provided). */
export const growthPlanCapacity = pgTable(
  "growth_plan_capacity",
  {
    planVersionId: uuid("plan_version_id")
      .notNull()
      .references(() => growthPlanVersions.id),
    month: text("month").notNull(),
    availableStaffHours: integer("available_staff_hours"),
    createdBy: uuid("created_by"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => ({
    cellUnique: uniqueIndex("uniq_growth_plan_capacity_cell").on(table.planVersionId, table.month),
  })
);

/** Acquisition channel of a legal entity (admin-set). Absent row = unattributed, never guessed. */
export const growthEntityChannels = pgTable("growth_entity_channels", {
  companyId: uuid("company_id")
    .primaryKey()
    .references(() => companies.id, { onDelete: "cascade" }),
  /** partner | abc_nr | direct | inbound */
  channel: text("channel").notNull(),
  sourceRef: text("source_ref"),
  setBy: uuid("set_by").references(() => users.id, { onDelete: "set null" }),
  setAt: timestamp("set_at").defaultNow().notNull(),
});
export type GrowthEntityChannel = typeof growthEntityChannels.$inferSelect;

/** Frozen month-end founder rows. Append-only; revision n+1 supersedes n for display, never rewrites it. */
export const growthMonthSnapshots = pgTable(
  "growth_month_snapshots",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    month: text("month").notNull(),
    revision: integer("revision").notNull(),
    payload: jsonb("payload").notNull(),
    createdBy: uuid("created_by"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    reason: text("reason"),
  },
  (table) => ({
    monthRevisionUnique: uniqueIndex("uniq_growth_month_snapshots_month_revision").on(
      table.month,
      table.revision
    ),
  })
);
export type GrowthMonthSnapshot = typeof growthMonthSnapshots.$inferSelect;

// ===========================
// C3: accountable acquisition tasks
// ===========================
// One row per durable business key. growth_task_events is the append-only completion record (a DB
// trigger rejects UPDATE and DELETE). Nothing in these tables sends a message.

export const growthTasks = pgTable(
  "growth_tasks",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    /** e.g. `lifecycle:setup_24h:<companyId>` or `prospect:followup_1bd:<prospectId>:<touchId>`. */
    businessKey: text("business_key").notNull(),
    /** setup_24h | migration_escalation_d7 | support_check_d14 | close_referral_d30 | renewal_review_d45 | followup_1bd */
    kind: text("kind").notNull(),
    companyId: uuid("company_id").references(() => companies.id, { onDelete: "set null" }),
    prospectId: uuid("prospect_id").references(() => growthProspects.id),
    ownerUserId: uuid("owner_user_id").references(() => users.id, { onDelete: "set null" }),
    dueAt: timestamp("due_at").notNull(),
    /** open | in_progress | done | cancelled | skipped_not_applicable | dead */
    status: text("status").notNull().default("open"),
    /** Generator retries for this subject (not message sends). */
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at"),
    lastError: text("last_error"),
    completedAt: timestamp("completed_at"),
    completedBy: uuid("completed_by").references(() => users.id, { onDelete: "set null" }),
    outcome: text("outcome"),
    note: text("note"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => ({
    keyUnique: uniqueIndex("uniq_growth_tasks_business_key").on(table.businessKey),
    statusDueIdx: index("idx_growth_tasks_status_due").on(table.status, table.dueAt),
    ownerIdx: index("idx_growth_tasks_owner").on(table.ownerUserId),
    companyIdx: index("idx_growth_tasks_company").on(table.companyId),
    prospectIdx: index("idx_growth_tasks_prospect").on(table.prospectId),
  })
);
export type GrowthTask = typeof growthTasks.$inferSelect;

export const growthTaskEvents = pgTable(
  "growth_task_events",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    taskId: uuid("task_id")
      .notNull()
      .references(() => growthTasks.id),
    /** created | assigned | started | completed | cancelled | auto_closed | dispatch_blocked | dispatched (reserved: written by the sending slice) | retry_scheduled | dead */
    eventType: text("event_type").notNull(),
    actorUserId: uuid("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    /** user | system */
    actorKind: text("actor_kind").notNull().default("user"),
    reason: text("reason"),
    detail: jsonb("detail").$type<Record<string, unknown>>(),
    occurredAt: timestamp("occurred_at").defaultNow().notNull(),
  },
  (table) => ({
    taskIdx: index("idx_growth_task_events_task").on(table.taskId, table.occurredAt),
  })
);
export type GrowthTaskEvent = typeof growthTaskEvents.$inferSelect;

// ===========================
// Practice quote requests (B1)
// ===========================
// Practice is an assisted sale: no published price. A public quote request is persisted with the
// scope the practice described, assigned to a sales owner and confirmed in the visitor's language.
// Quote terms are written by sales; acceptance creates a commercial engagement that is separate
// from, and grants nothing in, client access (firm_client_links).
export const practiceQuoteRequests = pgTable(
  "practice_quote_requests",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    reference: text("reference").notNull(),
    /** Idempotency key (the form's requestId, or a random one). */
    requestKey: text("request_key").notNull(),
    prospectId: uuid("prospect_id").references(() => growthProspects.id),
    /** en | ar */
    locale: text("locale").notNull().default("en"),
    firmName: text("firm_name").notNull(),
    contactName: text("contact_name").notNull(),
    contactEmail: text("contact_email").notNull(),
    contactPhone: text("contact_phone"),
    filesEstimate: integer("files_estimate"),
    seatsEstimate: integer("seats_estimate"),
    /** practice | client | split */
    payer: text("payer").notNull().default("practice"),
    coveredEntities: integer("covered_entities"),
    migrationScope: text("migration_scope"),
    documentAllowance: integer("document_allowance"),
    supportLevel: text("support_level"),
    renewalTerm: text("renewal_term"),
    notes: text("notes"),
    /** requested | quoted | accepted | declined | expired */
    status: text("status").notNull().default("requested"),
    salesOwnerUserId: uuid("sales_owner_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    salesAssignedAt: timestamp("sales_assigned_at"),
    confirmationOutboxId: uuid("confirmation_outbox_id"),
    quotedTerms: jsonb("quoted_terms").$type<Record<string, unknown>>(),
    quotedBy: uuid("quoted_by").references(() => users.id, { onDelete: "set null" }),
    quotedAt: timestamp("quoted_at"),
    decidedAt: timestamp("decided_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => ({
    referenceUnique: uniqueIndex("uniq_practice_quote_requests_reference").on(table.reference),
    keyUnique: uniqueIndex("uniq_practice_quote_requests_key").on(table.requestKey),
    ownerIdx: index("idx_practice_quote_requests_owner").on(table.salesOwnerUserId, table.status),
  })
);
export type PracticeQuoteRequest = typeof practiceQuoteRequests.$inferSelect;

export const practiceCommercialEngagements = pgTable(
  "practice_commercial_engagements",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    quoteId: uuid("quote_id")
      .notNull()
      .references(() => practiceQuoteRequests.id),
    firmId: uuid("firm_id").references(() => firms.id, { onDelete: "set null" }),
    /** active | suspended | ended */
    status: text("status").notNull().default("active"),
    terms: jsonb("terms").$type<Record<string, unknown>>().notNull(),
    acceptedByName: text("accepted_by_name").notNull(),
    acceptedByEmail: text("accepted_by_email").notNull(),
    acceptedVia: text("accepted_via").notNull(),
    recordedBy: uuid("recorded_by").references(() => users.id, { onDelete: "set null" }),
    acceptedAt: timestamp("accepted_at").defaultNow().notNull(),
    startsOn: text("starts_on"),
    renewsOn: text("renews_on"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => ({
    quoteUnique: uniqueIndex("uniq_practice_commercial_engagements_quote").on(table.quoteId),
  })
);
export type PracticeCommercialEngagement = typeof practiceCommercialEngagements.$inferSelect;
