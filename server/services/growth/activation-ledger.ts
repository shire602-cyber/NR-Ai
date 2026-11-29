// C2 paid-activation ledger.
//
// One legal entity (company id, never email) activates exactly once, when it has BOTH a cleared
// payment (`payment_cleared`) and a first eligible accounting action (`first_eligible_action`),
// in either order. Events are append-only and deduplicated by a business idempotency key at the DB;
// the activation row is unique per company, so replays and concurrent writers cannot double count.
//
// Lifecycle (refund, loss, reactivation, correction) and the monthly roll-forward are pure functions
// of the ledger (activation-timeline.ts); the activation row is a cached current state of them.
// Companies classified staff_demo / sandbox / internal_test never activate and never count.

import { and, asc, eq, inArray, isNull, ne, or, gte, lt, sql } from "drizzle-orm";
import { db, rowsFromResult } from "../../db";
import {
  engagements,
  growthBaselineEntities,
  growthCompanyClassifications,
  growthEntityActivations,
  growthEntityEvents,
  type GrowthEntityEvent,
} from "../../../shared/schema";
import { createLogger } from "../../config/logger";
import {
  reduceEntityTimeline,
  rollForwardWindow,
  type EntityTimeline,
  type RollForward,
  type RollForwardEntity,
} from "./activation-timeline";

export * from "./activation-timeline";

const log = createLogger("growth-activation-ledger");

export const COUNTED_EVENT_TYPES = ["payment_cleared", "first_eligible_action"] as const;
/** Move an entity out of (or back into) the active set; consumed by the lifecycle reducer. */
export const LIFECYCLE_EVENT_TYPES = [
  "payment_refunded",
  "entity_lost",
  "entity_reactivated",
  "correction",
] as const;
/** Recorded for analysis but never counted toward an activation. */
export const EXCLUDED_EVENT_TYPES = [
  "trial_started",
  "sandbox_activity",
  "staff_demo",
  "imported_history",
] as const;
export const GROWTH_EVENT_TYPES = [
  ...COUNTED_EVENT_TYPES,
  ...LIFECYCLE_EVENT_TYPES,
  ...EXCLUDED_EVENT_TYPES,
] as const;
export type GrowthEventType = (typeof GROWTH_EVENT_TYPES)[number];

/** Event types the lifecycle reducer reads (entity_reactivated is a derived marker, not an input). */
const REDUCER_EVENT_TYPES = [
  "payment_cleared",
  "first_eligible_action",
  "payment_refunded",
  "entity_lost",
  "correction",
] as const;

export const PAYMENT_SOURCES = ["stripe", "offline_nr", "practice_agreement"] as const;
export const ACTION_SOURCES = [
  "invoice_issued",
  "cash_sale_issued",
  "bill_posted",
  "bank_reconciled",
] as const;
export type ActionSource = (typeof ACTION_SOURCES)[number];

export const GROWTH_CLASSIFICATIONS = [
  "production",
  "staff_demo",
  "sandbox",
  "internal_test",
] as const;
export type GrowthClassification = (typeof GROWTH_CLASSIFICATIONS)[number];

/** Opening baseline cut-off: 30 Nov 2026 23:59:59 Asia/Dubai (UTC+4, no DST). */
export const BASELINE_CUTOFF = new Date("2026-11-30T23:59:59+04:00");

export type GrowthCohort = "new" | "adoption";

export interface GrowthEventInput {
  idempotencyKey: string;
  eventType: GrowthEventType;
  companyId: string;
  firmId?: string | null;
  source: string;
  sourceRef?: string | null;
  occurredAt: Date;
  actor?: string | null;
  correlationId?: string | null;
  environment?: string;
  /** Integer fils, for payment / refund evidence. */
  amountFils?: number | null;
  reason?: string | null;
}

export interface RecordResult {
  /** True when this call inserted the event (false = replay). */
  inserted: boolean;
  /** True when this call created the activation row. */
  activated: boolean;
}

// ─── Pure reducer (first activation evidence) ──────────────────────────────

type EvidenceEvent = Pick<
  GrowthEntityEvent,
  "id" | "eventType" | "companyId" | "firmId" | "occurredAt"
>;

export interface ActivationDecision {
  paymentEventId: string;
  actionEventId: string;
  activatedAt: Date;
  firmId: string | null;
}

function earliest(events: EvidenceEvent[], type: GrowthEventType): EvidenceEvent | null {
  let best: EvidenceEvent | null = null;
  for (const e of events) {
    if (e.eventType !== type) continue;
    if (
      !best ||
      e.occurredAt.getTime() < best.occurredAt.getTime() ||
      (e.occurredAt.getTime() === best.occurredAt.getTime() && e.id < best.id)
    ) {
      best = e;
    }
  }
  return best;
}

/**
 * Pure: given one entity's events and ignoring refunds and losses, decide whether (and on what
 * evidence) it is activated. The lifecycle-aware answer is `reduceEntityTimeline(...).firstActivation`.
 */
export function decideActivation(events: EvidenceEvent[]): ActivationDecision | null {
  const payment = earliest(events, "payment_cleared");
  const action = earliest(events, "first_eligible_action");
  if (!payment || !action) return null;
  const activatedAt =
    payment.occurredAt.getTime() >= action.occurredAt.getTime()
      ? payment.occurredAt
      : action.occurredAt;
  return {
    paymentEventId: payment.id,
    actionEventId: action.id,
    activatedAt,
    firmId: payment.firmId ?? action.firmId ?? null,
  };
}

export function validateGrowthEvent(evt: GrowthEventInput): void {
  if (!evt.idempotencyKey) throw new Error("growth event requires an idempotencyKey");
  if (!GROWTH_EVENT_TYPES.includes(evt.eventType)) {
    throw new Error(`unknown growth event type: ${evt.eventType}`);
  }
  if (!evt.companyId) throw new Error("growth event requires a companyId");
  if (
    evt.eventType === "payment_cleared" &&
    !(PAYMENT_SOURCES as readonly string[]).includes(evt.source)
  ) {
    throw new Error(`payment_cleared source must be one of ${PAYMENT_SOURCES.join(", ")}`);
  }
  if (
    evt.eventType === "first_eligible_action" &&
    !(ACTION_SOURCES as readonly string[]).includes(evt.source)
  ) {
    throw new Error(`first_eligible_action source must be one of ${ACTION_SOURCES.join(", ")}`);
  }
  if (evt.eventType === "payment_refunded") {
    if (!(PAYMENT_SOURCES as readonly string[]).includes(evt.source)) {
      throw new Error(`payment_refunded source must be one of ${PAYMENT_SOURCES.join(", ")}`);
    }
    if (!evt.sourceRef) throw new Error("payment_refunded requires the refunded payment sourceRef");
  }
  if (evt.eventType === "correction" && !evt.reason?.trim()) {
    throw new Error("correction requires a reason");
  }
  if (
    evt.amountFils !== undefined &&
    evt.amountFils !== null &&
    (!Number.isSafeInteger(evt.amountFils) || evt.amountFils < 0)
  ) {
    throw new Error("amountFils must be a non-negative integer (fils)");
  }
}

// ─── Dubai month boundaries ────────────────────────────────────────────────

/** [start, end) of a YYYY-MM month in Asia/Dubai (fixed UTC+4), as UTC instants. */
export function dubaiMonthRange(month: string): { start: Date; end: Date } {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);
  if (!m) throw new Error("month must be YYYY-MM");
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const offsetMs = 4 * 3_600_000;
  return {
    start: new Date(Date.UTC(y, mo - 1, 1) - offsetMs),
    end: new Date(Date.UTC(y, mo, 1) - offsetMs),
  };
}

// ─── DB operations ──────────────────────────────────────────────────────────

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function lockEntity(tx: Tx, companyId: string): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${"growth_activation:" + companyId}))`
  );
}

async function attributableFirm(tx: Tx, companyId: string, decided: string | null) {
  if (decided) return decided;
  const [row] = await tx
    .select({ firmId: engagements.firmId })
    .from(engagements)
    .where(eq(engagements.companyId, companyId))
    .orderBy(asc(engagements.createdAt))
    .limit(1);
  return row?.firmId ?? null;
}

async function classificationOf(tx: Tx, companyId: string): Promise<GrowthClassification> {
  const [row] = await tx
    .select({ classification: growthCompanyClassifications.classification })
    .from(growthCompanyClassifications)
    .where(eq(growthCompanyClassifications.companyId, companyId))
    .limit(1);
  return (row?.classification as GrowthClassification | undefined) ?? "production";
}

/** Current classification of a company (production when no row exists). */
export async function getCompanyClassification(companyId: string): Promise<{
  classification: GrowthClassification;
  previousClassification: string | null;
  reason: string | null;
  setBy: string | null;
  setAt: string | null;
}> {
  const [row] = await db
    .select()
    .from(growthCompanyClassifications)
    .where(eq(growthCompanyClassifications.companyId, companyId))
    .limit(1);
  return {
    classification: (row?.classification as GrowthClassification | undefined) ?? "production",
    previousClassification: row?.previousClassification ?? null,
    reason: row?.reason ?? null,
    setBy: row?.setBy ?? null,
    setAt: row?.setAt ? row.setAt.toISOString() : null,
  };
}

function rowStatusOf(timeline: EntityTimeline): "active" | "lost" | "reversed" {
  return timeline.state === "inactive" ? "reversed" : timeline.state;
}

function lastCauseOf(timeline: EntityTimeline): string | null {
  const last = timeline.transitions[timeline.transitions.length - 1];
  return last && last.cause !== "activation" ? last.cause : null;
}

/**
 * Bring the activation row in line with the ledger, inside the caller's transaction. Returns true
 * when this call created the row. Non-production companies never get a row and an existing row is
 * soft-excluded (evidence events are never touched).
 */
async function syncEntity(tx: Tx, companyId: string): Promise<boolean> {
  const classification = await classificationOf(tx, companyId);
  const [row] = await tx
    .select()
    .from(growthEntityActivations)
    .where(eq(growthEntityActivations.companyId, companyId))
    .limit(1);

  if (classification !== "production") {
    if (row && row.status !== "excluded") {
      await tx
        .update(growthEntityActivations)
        .set({
          status: "excluded",
          statusChangedAt: new Date(),
          statusReason: `classification:${classification}`,
        })
        .where(eq(growthEntityActivations.id, row.id));
    }
    return false;
  }

  const events = await tx
    .select()
    .from(growthEntityEvents)
    .where(
      and(
        eq(growthEntityEvents.companyId, companyId),
        inArray(growthEntityEvents.eventType, [...REDUCER_EVENT_TYPES])
      )
    );
  const timeline = reduceEntityTimeline(events);

  // Reactivation markers: derived evidence rows (ignored by the reducer), one per reactivation.
  for (const t of timeline.transitions) {
    if (t.kind !== "reactivated") continue;
    await tx
      .insert(growthEntityEvents)
      .values({
        idempotencyKey: `entity_reactivated:${companyId}:${t.eventId}`,
        eventType: "entity_reactivated",
        companyId,
        source: "ledger",
        sourceRef: t.eventId,
        occurredAt: t.at,
        actor: "growth-ledger",
        environment: process.env.NODE_ENV ?? "production",
      })
      .onConflictDoNothing({ target: growthEntityEvents.idempotencyKey });
  }

  const status = rowStatusOf(timeline);
  const decision = timeline.firstActivation;

  if (!row) {
    if (!decision) return false;
    const [baseline] = await tx
      .select({ companyId: growthBaselineEntities.companyId })
      .from(growthBaselineEntities)
      .where(eq(growthBaselineEntities.companyId, companyId))
      .limit(1);
    const firmId = await attributableFirm(tx, companyId, decision.firmId);
    const created = await tx
      .insert(growthEntityActivations)
      .values({
        companyId,
        firmId,
        paymentEventId: decision.paymentEventId,
        actionEventId: decision.actionEventId,
        activatedAt: decision.activatedAt,
        cohort: baseline ? "adoption" : "new",
        status,
        statusChangedAt: status === "active" ? null : new Date(),
        statusReason: status === "active" ? null : lastCauseOf(timeline),
      })
      .onConflictDoNothing({ target: growthEntityActivations.companyId })
      .returning({ id: growthEntityActivations.id });
    return created.length > 0;
  }

  const patch: Partial<typeof growthEntityActivations.$inferInsert> = {};
  if (row.status !== status) {
    patch.status = status;
    patch.statusChangedAt = new Date();
    patch.statusReason = status === "active" ? null : lastCauseOf(timeline);
  }
  if (
    decision &&
    (row.activatedAt.getTime() !== decision.activatedAt.getTime() ||
      row.paymentEventId !== decision.paymentEventId ||
      row.actionEventId !== decision.actionEventId)
  ) {
    patch.activatedAt = decision.activatedAt;
    patch.paymentEventId = decision.paymentEventId;
    patch.actionEventId = decision.actionEventId;
  }
  if (Object.keys(patch).length) {
    await tx
      .update(growthEntityActivations)
      .set(patch)
      .where(eq(growthEntityActivations.id, row.id));
  }
  return false;
}

/** Idempotently insert an event, then re-derive the entity's activation, all in one transaction. */
export async function recordGrowthEvent(evt: GrowthEventInput): Promise<RecordResult> {
  validateGrowthEvent(evt);
  return db.transaction(async (tx) => {
    await lockEntity(tx, evt.companyId);
    const inserted = await tx
      .insert(growthEntityEvents)
      .values({
        idempotencyKey: evt.idempotencyKey,
        eventType: evt.eventType,
        companyId: evt.companyId,
        firmId: evt.firmId ?? null,
        source: evt.source,
        sourceRef: evt.sourceRef ?? null,
        occurredAt: evt.occurredAt,
        actor: evt.actor ?? null,
        correlationId: evt.correlationId ?? null,
        environment: evt.environment ?? process.env.NODE_ENV ?? "production",
        amountFils: evt.amountFils ?? null,
        reason: evt.reason ?? null,
      })
      .onConflictDoNothing({ target: growthEntityEvents.idempotencyKey })
      .returning({ id: growthEntityEvents.id });
    // Attempt even on a replay: heals an activation missed by an earlier failed attempt.
    const activated = await syncEntity(tx, evt.companyId);
    return { inserted: inserted.length > 0, activated };
  });
}

/** Never throws: producers call this from billing/accounting paths that must not fail on growth. */
export async function recordGrowthEventSafe(evt: GrowthEventInput): Promise<RecordResult | null> {
  try {
    return await recordGrowthEvent(evt);
  } catch (err) {
    log.error(
      { err: err instanceof Error ? err.message : String(err), key: evt.idempotencyKey },
      "Growth event recording failed; continuing"
    );
    return null;
  }
}

/**
 * First eligible accounting action. One key per company, so only the first ever counts. Call it
 * AFTER the originating transaction commits. Never throws.
 */
export function recordFirstActionSafe(input: {
  companyId: string;
  source: ActionSource;
  sourceRef: string;
  occurredAt?: Date | null;
  actor?: string | null;
}): Promise<RecordResult | null> {
  return recordGrowthEventSafe({
    idempotencyKey: `first_action:${input.companyId}`,
    eventType: "first_eligible_action",
    companyId: input.companyId,
    source: input.source,
    sourceRef: input.sourceRef,
    occurredAt: input.occurredAt ?? new Date(),
    actor: input.actor ?? null,
  });
}

/**
 * A bill reached the posted state (final approval wrote the A/P journal). Opening-balance bills
 * (origin "import") are not activity. Call after commit; never throws.
 */
export function recordBillPostedFirstAction(
  bill: { id: string; company_id: string; origin?: string | null },
  actorId: string | null
): Promise<RecordResult | null> {
  if (bill.origin === "import") return Promise.resolve(null);
  return recordFirstActionSafe({
    companyId: bill.company_id,
    source: "bill_posted",
    sourceRef: bill.id,
    actor: actorId,
  });
}

/** Set (or change) a company's growth classification, audit who/when, and re-derive its activation. */
export async function setCompanyClassification(input: {
  companyId: string;
  classification: GrowthClassification;
  setBy: string | null;
  reason?: string | null;
}): Promise<{
  classification: GrowthClassification;
  previousClassification: GrowthClassification;
  changed: boolean;
}> {
  if (!GROWTH_CLASSIFICATIONS.includes(input.classification)) {
    throw new Error(`unknown classification: ${input.classification}`);
  }
  return db.transaction(async (tx) => {
    await lockEntity(tx, input.companyId);
    const previous = await classificationOf(tx, input.companyId);
    await tx
      .insert(growthCompanyClassifications)
      .values({
        companyId: input.companyId,
        classification: input.classification,
        previousClassification: previous,
        reason: input.reason ?? null,
        setBy: input.setBy,
      })
      .onConflictDoUpdate({
        target: growthCompanyClassifications.companyId,
        set: {
          classification: input.classification,
          previousClassification: previous,
          reason: input.reason ?? null,
          setBy: input.setBy,
          setAt: new Date(),
        },
      });
    await syncEntity(tx, input.companyId);
    return {
      classification: input.classification,
      previousClassification: previous,
      changed: previous !== input.classification,
    };
  });
}

/** Recompute activations from the event ledger (all entities, or one). Returns rows created. */
export async function recomputeActivationsFromLedger(companyId?: string): Promise<number> {
  const ids = companyId
    ? [companyId]
    : (
        await db
          .selectDistinct({ companyId: growthEntityEvents.companyId })
          .from(growthEntityEvents)
      ).map((r) => r.companyId);
  let created = 0;
  for (const id of ids) {
    const ok = await db.transaction(async (tx) => {
      await lockEntity(tx, id);
      return syncEntity(tx, id);
    });
    if (ok) created += 1;
  }
  return created;
}

/** Freeze the opening-universe baseline (idempotent). */
export async function freezeGrowthBaseline(companyIds: string[]): Promise<number> {
  if (!companyIds.length) return 0;
  const rows = await db
    .insert(growthBaselineEntities)
    .values(companyIds.map((companyId) => ({ companyId })))
    .onConflictDoNothing()
    .returning({ companyId: growthBaselineEntities.companyId });
  return rows.length;
}

export type MonthlyActivationCount =
  | { state: "ok"; month: string; new: number; adoption: number; total: number }
  | { state: "unavailable"; month: string; unavailableSources: string[] };

/**
 * New activations in a Dubai calendar month, by cohort (gross: a later reversal is a correction in
 * its own month, never a rewrite of this one). Excluded (non-production) companies never count.
 * When a source that feeds an activation is flagged unavailable the answer is an explicit
 * "unavailable", never 0.
 */
export async function countMonthlyActivations(
  month: string,
  opts: { unavailableSources?: string[] } = {}
): Promise<MonthlyActivationCount> {
  const unavailableSources = opts.unavailableSources ?? [];
  if (unavailableSources.length) return { state: "unavailable", month, unavailableSources };
  const { start, end } = dubaiMonthRange(month);
  const rows = await db
    .select({ cohort: growthEntityActivations.cohort, n: sql<number>`count(*)::int` })
    .from(growthEntityActivations)
    .where(
      and(
        gte(growthEntityActivations.activatedAt, start),
        lt(growthEntityActivations.activatedAt, end),
        ne(growthEntityActivations.status, "excluded")
      )
    )
    .groupBy(growthEntityActivations.cohort);
  const get = (c: GrowthCohort) => Number(rows.find((r) => r.cohort === c)?.n ?? 0);
  return {
    state: "ok",
    month,
    new: get("new"),
    adoption: get("adoption"),
    total: get("new") + get("adoption"),
  };
}

/**
 * Opening active + new + reactivated - lost - corrections = closing, per cohort, for a Dubai month,
 * derived from the event ledger (production companies only). "Opening" counts ledger activations
 * only: customers that were already paying before the ledger started are not in it.
 */
export async function computeRollForward(month: string): Promise<RollForward> {
  const { start, end } = dubaiMonthRange(month);
  const rows = await db
    .select({
      id: growthEntityEvents.id,
      eventType: growthEntityEvents.eventType,
      companyId: growthEntityEvents.companyId,
      firmId: growthEntityEvents.firmId,
      occurredAt: growthEntityEvents.occurredAt,
      source: growthEntityEvents.source,
      sourceRef: growthEntityEvents.sourceRef,
      baselineId: growthBaselineEntities.companyId,
    })
    .from(growthEntityEvents)
    .leftJoin(
      growthCompanyClassifications,
      eq(growthCompanyClassifications.companyId, growthEntityEvents.companyId)
    )
    .leftJoin(
      growthBaselineEntities,
      eq(growthBaselineEntities.companyId, growthEntityEvents.companyId)
    )
    .where(
      and(
        inArray(growthEntityEvents.eventType, [...REDUCER_EVENT_TYPES]),
        or(
          isNull(growthCompanyClassifications.classification),
          eq(growthCompanyClassifications.classification, "production")
        )
      )
    );
  const byCompany = new Map<string, { adoption: boolean; events: typeof rows }>();
  for (const r of rows) {
    let g = byCompany.get(r.companyId);
    if (!g) {
      g = { adoption: r.baselineId !== null, events: [] };
      byCompany.set(r.companyId, g);
    }
    g.events.push(r);
  }
  const entities: RollForwardEntity[] = [];
  for (const g of byCompany.values()) {
    entities.push({
      cohort: g.adoption ? "adoption" : "new",
      transitions: reduceEntityTimeline(g.events).transitions,
    });
  }
  return rollForwardWindow(month, entities, start, end);
}

export interface ActivationDrilldownRow {
  companyId: string;
  firmId: string | null;
  cohort: string;
  status: string;
  activatedAt: string;
  payment: { eventId: string; source: string; sourceRef: string | null };
  action: { eventId: string; source: string; sourceRef: string | null };
}

interface DrilldownSqlRow {
  company_id: string;
  firm_id: string | null;
  cohort: string;
  status: string;
  activated_at: Date | string;
  p_id: string;
  p_source: string;
  p_ref: string | null;
  x_id: string;
  x_source: string;
  x_ref: string | null;
}

export async function listMonthlyActivations(month: string): Promise<ActivationDrilldownRow[]> {
  const { start, end } = dubaiMonthRange(month);
  const result = await db.execute(sql`
    SELECT a.company_id, a.firm_id, a.cohort, a.status, a.activated_at,
           p.id AS p_id, p.source AS p_source, p.source_ref AS p_ref,
           x.id AS x_id, x.source AS x_source, x.source_ref AS x_ref
      FROM growth_entity_activations a
      JOIN growth_entity_events p ON p.id = a.payment_event_id
      JOIN growth_entity_events x ON x.id = a.action_event_id
     WHERE a.activated_at >= ${start.toISOString()}::timestamp AND a.activated_at < ${end.toISOString()}::timestamp
       AND a.status <> 'excluded'
     ORDER BY a.activated_at, a.company_id`);
  return rowsFromResult<Record<string, unknown> & DrilldownSqlRow>(result).map((r) => ({
    companyId: r.company_id,
    firmId: r.firm_id ?? null,
    cohort: r.cohort,
    status: r.status,
    activatedAt: (r.activated_at instanceof Date
      ? r.activated_at
      : new Date(`${String(r.activated_at).replace(" ", "T")}Z`)
    ).toISOString(),
    payment: { eventId: r.p_id, source: r.p_source, sourceRef: r.p_ref ?? null },
    action: { eventId: r.x_id, source: r.x_source, sourceRef: r.x_ref ?? null },
  }));
}
