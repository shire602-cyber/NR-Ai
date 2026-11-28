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
