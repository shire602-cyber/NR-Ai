// C3 task generator runner: a thin DB layer over the pure planner (task-planner.ts).
//
//   lifecycle  reads the C2 ledger for companies with recent activity or live lifecycle tasks, plans
//              setup_24h / d7 / d14 / d30 / d45 tasks, auto-closes or cancels open ones.
//   followups  reads referral touches (abc_crm, nr_referral, practice_referral) and plans a
//              followup_1bd task per touch.
//
// Idempotent: tasks are keyed by business_key (UNIQUE, ON CONFLICT DO NOTHING), so a rerun creates
// nothing. Per-subject failures are isolated: the subject's live tasks get attempts + 1, last_error and
// an exponential next_attempt_at; after MAX_GENERATOR_ATTEMPTS they go `dead` (staff must complete or
// cancel them). A subject with no task row yet has nowhere to record a failure: it is logged and simply
// retried on the next run (the generator is idempotent).
//
// Registered in the job registry behind GROWTH_TASKS_JOB_ENABLED (default off).

import { eq, inArray, sql } from "drizzle-orm";
import { db, rowsFromResult } from "../../db";
import { growthTaskEvents, growthTasks } from "../../../shared/schema";
import { createLogger } from "../../config/logger";
import { listJobs, registerJob } from "../../platform/job-registry";
import type { TimelineEvent } from "./activation-timeline";
import {
  followupKey,
  LIFECYCLE_KINDS,
  LIFECYCLE_LOOKBACK_DAYS,
  LIVE_TASK_STATUSES,
  planFollowup,
  planLifecycleTasks,
  REFERRAL_SOURCES,
  type ExistingTask,
  type TaskPlan,
  type TaskStatus,
} from "./task-planner";
import { closePlannedTask, insertPlannedTask, type Tx } from "./tasks";

const log = createLogger("growth-task-generator");

export const MAX_GENERATOR_ATTEMPTS = 5;
const BACKOFF_BASE_MS = 5 * 60_000;
const BACKOFF_CAP_MS = 6 * 3_600_000;
const CHUNK = 200;
const LEDGER_EVENT_TYPES = [
  "payment_cleared",
  "first_eligible_action",
  "payment_refunded",
  "entity_lost",
  "correction",
] as const;

/** Delay before retry number `attempts` (1-based): 5m, 10m, 20m ... capped at 6h. */
export function nextAttemptDelayMs(attempts: number): number {
  const n = Math.max(1, Math.floor(attempts));
  return Math.min(BACKOFF_BASE_MS * 2 ** (n - 1), BACKOFF_CAP_MS);
}

export interface GeneratorCounts {
  created: number;
  skippedNotApplicable: number;
  autoClosed: number;
  cancelled: number;
  failed: number;
  dead: number;
  backedOff: number;
}
export interface GeneratorResult {
  lifecycle: GeneratorCounts & { companies: number };
  followups: GeneratorCounts & { touches: number };
}

const emptyCounts = (): GeneratorCounts => ({
  created: 0,
  skippedNotApplicable: 0,
  autoClosed: 0,
  cancelled: 0,
  failed: 0,
  dead: 0,
  backedOff: 0,
});

type TaskRow = {
  business_key: string;
  status: TaskStatus;
  company_id: string | null;
  prospect_id: string | null;
  attempts: number;
  next_attempt_at: Date | null;
};

async function applyPlan(
  tx: Tx,
  plan: TaskPlan,
  subject: { companyId?: string | null; prospectId?: string | null; ownerUserId?: string | null },
  counts: GeneratorCounts,
  now: Date
): Promise<void> {
  for (const planned of plan.create) {
    const row = await insertPlannedTask(tx, planned, subject, now);
    if (!row) continue;
    if (planned.status === "skipped_not_applicable") counts.skippedNotApplicable += 1;
    else counts.created += 1;
  }
  for (const close of plan.close) {
    if (await closePlannedTask(tx, close, now)) {
      if (close.mode === "auto_close") counts.autoClosed += 1;
      else counts.cancelled += 1;
    }
  }
}

/** The subject had a generator failure: back its live tasks off, or mark them dead. */
export async function recordFailure(
  subject: { companyId?: string; prospectId?: string },
  err: unknown,
  counts: GeneratorCounts,
  now: Date
): Promise<void> {
  counts.failed += 1;
  const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
  log.error({ err, subject }, "Growth task generator failed for a subject");
  try {
    await db.transaction(async (tx) => {
      const where = subject.companyId
        ? sql`company_id = ${subject.companyId}::uuid AND kind IN (${sql.join(
            LIFECYCLE_KINDS.map((k) => sql`${k}`),
            sql`, `
          )})`
        : sql`prospect_id = ${subject.prospectId}::uuid AND kind = 'followup_1bd'`;
      const rows = rowsFromResult<{ id: string; attempts: number }>(
        await tx.execute(sql`
          SELECT id, attempts FROM growth_tasks
          WHERE ${where} AND status IN ('open', 'in_progress') FOR UPDATE`)
      );
      for (const r of rows) {
        const attempts = r.attempts + 1;
        const dead = attempts >= MAX_GENERATOR_ATTEMPTS;
        const next = dead ? null : new Date(now.getTime() + nextAttemptDelayMs(attempts));
        await tx
          .update(growthTasks)
          .set({
            attempts,
            lastError: message,
            nextAttemptAt: next,
            ...(dead ? { status: "dead" } : {}),
            updatedAt: now,
          })
          .where(eq(growthTasks.id, r.id));
        await tx.insert(growthTaskEvents).values({
          taskId: r.id,
          eventType: dead ? "dead" : "retry_scheduled",
          actorKind: "system",
          reason: message,
          detail: { attempts, nextAttemptAt: next?.toISOString() ?? null },
        });
        if (dead) counts.dead += 1;
      }
    });
  } catch (inner) {
    log.error({ err: inner }, "Could not record growth task generator failure");
  }
}

function backedOff(rows: TaskRow[], now: Date): boolean {
  return rows.some(
    (r) =>
      (LIVE_TASK_STATUSES as readonly string[]).includes(r.status) &&
      r.next_attempt_at !== null &&
      r.next_attempt_at.getTime() > now.getTime()
  );
}

/** Clear retry state after a subject succeeds again. */
async function clearRetryState(tx: Tx, rows: TaskRow[]): Promise<void> {
  const ids = rows.filter((r) => r.attempts > 0 && r.status !== "dead").map((r) => r.business_key);
  if (!ids.length) return;
  await tx
    .update(growthTasks)
    .set({ attempts: 0, lastError: null, nextAttemptAt: null })
    .where(inArray(growthTasks.businessKey, ids));
}

// ─── Lifecycle ─────────────────────────────────────────────────────────────

export async function runLifecycleGenerator(
  now: Date = new Date()
): Promise<GeneratorResult["lifecycle"]> {
  const counts = { ...emptyCounts(), companies: 0 };
  const horizon = new Date(now.getTime() - (LIFECYCLE_LOOKBACK_DAYS + 60) * 86_400_000);
  const kinds = sql.join(
    LIFECYCLE_KINDS.map((k) => sql`${k}`),
    sql`, `
  );
  const candidates = rowsFromResult<{ company_id: string }>(
    await db.execute(sql`
      SELECT DISTINCT company_id FROM growth_entity_events
        WHERE occurred_at > ${horizon.toISOString()}::timestamp
          AND event_type IN (${sql.join(
            LEDGER_EVENT_TYPES.map((t) => sql`${t}`),
            sql`, `
          )})
      UNION
      SELECT company_id FROM growth_tasks
        WHERE company_id IS NOT NULL AND kind IN (${kinds}) AND status IN ('open', 'in_progress')`)
  ).map((r) => r.company_id);

  for (let i = 0; i < candidates.length; i += CHUNK) {
    const ids = candidates.slice(i, i + CHUNK);
    const idList = sql.join(
      ids.map((id) => sql`${id}::uuid`),
      sql`, `
    );
    const events = rowsFromResult<Record<string, unknown>>(
      await db.execute(sql`
        SELECT id, event_type, company_id, firm_id, occurred_at, source, source_ref
        FROM growth_entity_events
        WHERE company_id IN (${idList}) AND event_type IN (${sql.join(
          LEDGER_EVENT_TYPES.map((t) => sql`${t}`),
          sql`, `
        )})`)
    );
    const byCompany = new Map<string, TimelineEvent[]>();
    for (const e of events) {
      const list = byCompany.get(e.company_id as string) ?? [];
      list.push({
        id: e.id as string,
        eventType: e.event_type as string,
        companyId: e.company_id as string,
        firmId: (e.firm_id as string | null) ?? null,
        occurredAt: new Date(e.occurred_at as string | Date),
        source: e.source as string,
        sourceRef: (e.source_ref as string | null) ?? null,
      });
      byCompany.set(e.company_id as string, list);
    }
    const classes = new Map(
      rowsFromResult<{ company_id: string; classification: string }>(
        await db.execute(
          sql`SELECT company_id, classification FROM growth_company_classifications WHERE company_id IN (${idList})`
        )
      ).map((r) => [r.company_id, r.classification])
    );
    const tasksByCompany = new Map<string, TaskRow[]>();
    for (const r of rowsFromResult<TaskRow>(
      await db.execute(sql`
        SELECT business_key, status, company_id, prospect_id, attempts, next_attempt_at
        FROM growth_tasks WHERE company_id IN (${idList}) AND kind IN (${kinds})`)
    )) {
      const row = { ...r, next_attempt_at: r.next_attempt_at ? new Date(r.next_attempt_at) : null };
      const list = tasksByCompany.get(r.company_id as string) ?? [];
      list.push(row);
      tasksByCompany.set(r.company_id as string, list);
    }
    const owners = new Map(
      rowsFromResult<{ linked_company_id: string; owner_user_id: string | null }>(
        await db.execute(sql`
          SELECT linked_company_id, owner_user_id FROM growth_prospects
          WHERE linked_company_id IN (${idList}) AND merged_into_id IS NULL
          ORDER BY created_at DESC`)
      )
        .reverse()
        .map((r) => [r.linked_company_id, r.owner_user_id])
    );

    for (const companyId of ids) {
      counts.companies += 1;
      const existingRows = tasksByCompany.get(companyId) ?? [];
      if (backedOff(existingRows, now)) {
        counts.backedOff += 1;
        continue;
      }
      try {
        const existing: ExistingTask[] = existingRows.map((r) => ({
          businessKey: r.business_key,
          status: r.status,
        }));
        const plan = planLifecycleTasks(
          {
            companyId,
            classification: classes.get(companyId) ?? "production",
            events: byCompany.get(companyId) ?? [],
            existing,
          },
          now
        );
        await db.transaction(async (tx) => {
          await applyPlan(
            tx,
            plan,
            { companyId, ownerUserId: owners.get(companyId) ?? null },
            counts,
            now
          );
          await clearRetryState(tx, existingRows);
        });
      } catch (err) {
        await recordFailure({ companyId }, err, counts, now);
      }
    }
  }
  return counts;
}

// ─── Referral follow-ups ───────────────────────────────────────────────────

export async function runFollowupGenerator(
  now: Date = new Date()
): Promise<GeneratorResult["followups"]> {
  const counts = { ...emptyCounts(), touches: 0 };
  const cutoff = new Date(now.getTime() - (LIFECYCLE_LOOKBACK_DAYS + 10) * 86_400_000);
  const sources = sql.join(
    REFERRAL_SOURCES.map((s) => sql`${s}`),
    sql`, `
  );
  const rows = rowsFromResult<Record<string, unknown>>(
    await db.execute(sql`
      SELECT t.id AS touch_id, t.ingested_prospect_id, t.prospect_id, t.source, t.received_at,
             p.stage, p.suppressed_at, p.merged_into_id, p.owner_user_id,
             k.status AS task_status, k.business_key, k.attempts, k.next_attempt_at,
             k.prospect_id AS task_prospect_id
      FROM growth_prospect_touches t
      JOIN growth_prospects p ON p.id = t.prospect_id
      LEFT JOIN growth_tasks k
        ON k.business_key = 'prospect:followup_1bd:' || t.ingested_prospect_id::text || ':' || t.id::text
      WHERE t.source IN (${sources})
        AND (t.received_at > ${cutoff.toISOString()}::timestamp
             OR k.status IN ('open', 'in_progress'))
      ORDER BY t.received_at`)
  );
  for (const r of rows) {
    counts.touches += 1;
    const touchId = r.touch_id as string;
    const prospectId = r.prospect_id as string;
    const key = followupKey(r.ingested_prospect_id as string, touchId);
    const existing: ExistingTask | null = r.task_status
      ? { businessKey: key, status: r.task_status as TaskStatus }
      : null;
    const nextAttempt = r.next_attempt_at ? new Date(r.next_attempt_at as string | Date) : null;
    if (
      existing &&
      (LIVE_TASK_STATUSES as readonly string[]).includes(existing.status) &&
      nextAttempt &&
      nextAttempt.getTime() > now.getTime()
    ) {
      counts.backedOff += 1;
      continue;
    }
    try {
      const plan = planFollowup(
        {
          prospectId: r.ingested_prospect_id as string,
          touchId,
          touchSource: r.source as string,
          touchReceivedAt: new Date(r.received_at as string | Date),
          stage: r.stage as string,
          suppressed: r.suppressed_at !== null,
          merged: r.merged_into_id !== null,
          existing,
        },
        now
      );
      await db.transaction(async (tx) => {
        await applyPlan(
          tx,
          plan,
          { prospectId, ownerUserId: (r.owner_user_id as string | null) ?? null },
          counts,
          now
        );
        if (existing && Number(r.attempts) > 0 && existing.status !== "dead") {
          await tx
            .update(growthTasks)
            .set({ attempts: 0, lastError: null, nextAttemptAt: null })
            .where(inArray(growthTasks.businessKey, [key]));
        }
        // The touch moved to a survivor on merge: keep the live task pointing at the live prospect.
        if (existing && r.task_prospect_id !== prospectId) {
          await tx.execute(sql`
            UPDATE growth_tasks SET prospect_id = ${prospectId}::uuid
            WHERE business_key = ${key} AND status IN ('open', 'in_progress')`);
        }
      });
    } catch (err) {
      await recordFailure({ prospectId }, err, counts, now);
    }
  }
  return counts;
}

// ─── Entry points ──────────────────────────────────────────────────────────

let running = false;

export class GeneratorBusyError extends Error {
  constructor() {
    super("The growth task generator is already running");
  }
}

/** Run both generators once. Throws GeneratorBusyError when a run is already in flight here. */
export async function runGrowthTaskGenerators(now: Date = new Date()): Promise<GeneratorResult> {
  if (running) throw new GeneratorBusyError();
  running = true;
  try {
    const lifecycle = await runLifecycleGenerator(now);
    const followups = await runFollowupGenerator(now);
    return { lifecycle, followups };
  } finally {
    running = false;
  }
}

export const GROWTH_TASK_JOB_NAME = "growth.taskGenerator";

/**
 * Register the generator in the job registry (every 15 minutes). OFF unless GROWTH_TASKS_JOB_ENABLED is
 * exactly "true": it only creates internal tasks, but a boot-time writer on a fresh deploy should be an
 * explicit decision. Safe to call repeatedly.
 */
export function registerGrowthTaskJob(
  env: Record<string, string | undefined> = process.env
): boolean {
  if (env.GROWTH_TASKS_JOB_ENABLED !== "true") return false;
  if (listJobs().some((j) => j.name === GROWTH_TASK_JOB_NAME)) return true;
  registerJob({
    name: GROWTH_TASK_JOB_NAME,
    cron: "*/15 * * * *",
    description: "Generate and reconcile accountable growth acquisition tasks (no messages sent)",
    run: async () => {
      try {
        const result = await runGrowthTaskGenerators();
        log.info(result, "Growth task generator tick");
      } catch (err) {
        if (!(err instanceof GeneratorBusyError)) throw err;
      }
    },
  });
  return true;
}
