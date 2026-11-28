// C2 paid-activation ledger.
//
// One legal entity (company id, never email) activates exactly once, when it has BOTH a cleared
// payment (`payment_cleared`) and a first eligible accounting action (`first_eligible_action`),
// in either order. Events are append-only and deduplicated by a business idempotency key at the DB;
// the activation row is unique per company, so replays and concurrent writers cannot double count.

import { and, asc, eq, gte, lt, sql } from "drizzle-orm";
import { db, rowsFromResult } from "../../db";
import {
  engagements,
  growthBaselineEntities,
  growthEntityActivations,
  growthEntityEvents,
  type GrowthEntityEvent,
} from "../../../shared/schema";
import { createLogger } from "../../config/logger";

const log = createLogger("growth-activation-ledger");

export const COUNTED_EVENT_TYPES = ["payment_cleared", "first_eligible_action"] as const;
/** Recorded for analysis but never counted toward an activation. */
export const EXCLUDED_EVENT_TYPES = [
  "trial_started",
  "sandbox_activity",
  "staff_demo",
  "imported_history",
] as const;
export const GROWTH_EVENT_TYPES = [...COUNTED_EVENT_TYPES, ...EXCLUDED_EVENT_TYPES] as const;
export type GrowthEventType = (typeof GROWTH_EVENT_TYPES)[number];

export const PAYMENT_SOURCES = ["stripe", "offline_nr", "practice_agreement"] as const;
export const ACTION_SOURCES = ["invoice_issued", "bill_posted", "bank_reconciled"] as const;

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
}

export interface RecordResult {
  /** True when this call inserted the event (false = replay). */
  inserted: boolean;
  /** True when this call created the activation row. */
  activated: boolean;
}

// ─── Pure reducer ───────────────────────────────────────────────────────────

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

/** Pure: given one entity's events, decide whether (and on what evidence) it is activated. */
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

/** Try to write the activation for one entity inside the caller's transaction. */
async function attemptActivation(tx: Tx, companyId: string): Promise<boolean> {
  const events = await tx
    .select()
    .from(growthEntityEvents)
    .where(eq(growthEntityEvents.companyId, companyId));
  const decision = decideActivation(events);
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
    })
    .onConflictDoNothing({ target: growthEntityActivations.companyId })
    .returning({ id: growthEntityActivations.id });
  return created.length > 0;
}

/** Idempotently insert an event, then attempt activation, all in one transaction. */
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
      })
      .onConflictDoNothing({ target: growthEntityEvents.idempotencyKey })
      .returning({ id: growthEntityEvents.id });
    // Attempt even on a replay: heals an activation missed by an earlier failed attempt.
    const activated = await attemptActivation(tx, evt.companyId);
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
      return attemptActivation(tx, id);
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
 * New activations in a Dubai calendar month, by cohort. When a source that feeds an activation is
 * flagged unavailable the answer is an explicit "unavailable", never 0.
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
        lt(growthEntityActivations.activatedAt, end)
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

export interface ActivationDrilldownRow {
  companyId: string;
  firmId: string | null;
  cohort: string;
  activatedAt: string;
  payment: { eventId: string; source: string; sourceRef: string | null };
  action: { eventId: string; source: string; sourceRef: string | null };
}

interface DrilldownSqlRow {
  company_id: string;
  firm_id: string | null;
  cohort: string;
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
    SELECT a.company_id, a.firm_id, a.cohort, a.activated_at,
           p.id AS p_id, p.source AS p_source, p.source_ref AS p_ref,
           x.id AS x_id, x.source AS x_source, x.source_ref AS x_ref
      FROM growth_entity_activations a
      JOIN growth_entity_events p ON p.id = a.payment_event_id
      JOIN growth_entity_events x ON x.id = a.action_event_id
     WHERE a.activated_at >= ${start.toISOString()}::timestamp AND a.activated_at < ${end.toISOString()}::timestamp
     ORDER BY a.activated_at, a.company_id`);
  return rowsFromResult<Record<string, unknown> & DrilldownSqlRow>(result).map((r) => ({
    companyId: r.company_id,
    firmId: r.firm_id ?? null,
    cohort: r.cohort,
    activatedAt: (r.activated_at instanceof Date
      ? r.activated_at
      : new Date(`${String(r.activated_at).replace(" ", "T")}Z`)
    ).toISOString(),
    payment: { eventId: r.p_id, source: r.p_source, sourceRef: r.p_ref ?? null },
    action: { eventId: r.x_id, source: r.x_source, sourceRef: r.x_ref ?? null },
  }));
}
