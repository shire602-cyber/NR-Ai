// Growth system: paid-activation ledger (C2).
// Part of the shared/schema.ts barrel; import from "@shared/schema".
//
// growth_entity_events is append-only evidence (a DB trigger rejects UPDATE; replays are absorbed by
// the UNIQUE idempotency_key). growth_entity_activations holds at most one row per legal entity
// (company id), written transactionally by server/services/growth/activation-ledger.ts.

import {
  bigint,
  index,
  integer,
  jsonb,
  pgTable,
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
