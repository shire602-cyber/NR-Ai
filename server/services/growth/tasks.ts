// C3 growth tasks: storage-level operations (create, close, assign, start, complete, cancel, list,
// detail). Every state change writes a growth_task_events row in the same transaction; that append-only
// trail is the visible completion record. Nothing here sends a message.

import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { db, rowsFromResult } from "../../db";
import {
  companies,
  growthProspects,
  growthTaskEvents,
  growthTasks,
  users,
  type GrowthTask,
} from "../../../shared/schema";
import type { TaskCompleteInput, TaskListQuery } from "../../../shared/validators/growth-tasks";
import { DomainError } from "../../errors";
import { dubaiDayRange } from "./dubai-time";
import { LIVE_TASK_STATUSES, type PlannedClose, type PlannedTask } from "./task-planner";

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface TaskSubject {
  companyId?: string | null;
  prospectId?: string | null;
  ownerUserId?: string | null;
}

/** Insert a planned task if its business key is new. Returns the row when inserted, else null. */
export async function insertPlannedTask(
  tx: Tx,
  planned: PlannedTask,
  subject: TaskSubject,
  now: Date
): Promise<GrowthTask | null> {
  const skipped = planned.status === "skipped_not_applicable";
  const [row] = await tx
    .insert(growthTasks)
    .values({
      businessKey: planned.businessKey,
      kind: planned.kind,
      companyId: subject.companyId ?? null,
      prospectId: subject.prospectId ?? null,
      ownerUserId: skipped ? null : (subject.ownerUserId ?? null),
      dueAt: planned.dueAt,
      status: planned.status,
      completedAt: skipped ? now : null,
      outcome: skipped ? "not_applicable" : null,
      note: planned.reason,
    })
    .onConflictDoNothing({ target: growthTasks.businessKey })
    .returning();
  if (!row) return null;
  await tx.insert(growthTaskEvents).values({
    taskId: row.id,
    eventType: "created",
    actorKind: "system",
    reason: planned.reason,
    detail: { kind: planned.kind, dueAt: planned.dueAt.toISOString(), status: planned.status },
  });
  if (skipped) {
    await tx.insert(growthTaskEvents).values({
      taskId: row.id,
      eventType: "auto_closed",
      actorKind: "system",
      reason: planned.reason,
    });
  } else if (row.ownerUserId) {
    await tx.insert(growthTaskEvents).values({
      taskId: row.id,
      eventType: "assigned",
      actorKind: "system",
      reason: "Defaulted to the owner of the linked prospect.",
      detail: { ownerUserId: row.ownerUserId },
    });
  }
  return row;
}

/** Close or cancel a live task by business key. Returns false when it was not live. */
export async function closePlannedTask(tx: Tx, close: PlannedClose, now: Date): Promise<boolean> {
  const auto = close.mode === "auto_close";
  const [row] = await tx
    .update(growthTasks)
    .set({
      status: auto ? "skipped_not_applicable" : "cancelled",
      outcome: auto ? "condition_resolved" : "subject_reversed",
      note: close.reason,
      completedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(growthTasks.businessKey, close.businessKey),
        inArray(growthTasks.status, [...LIVE_TASK_STATUSES])
      )
    )
    .returning({ id: growthTasks.id });
  if (!row) return false;
  await tx.insert(growthTaskEvents).values({
    taskId: row.id,
    eventType: auto ? "auto_closed" : "cancelled",
    actorKind: "system",
    reason: close.reason,
  });
  return true;
}

// ─── Admin operations ──────────────────────────────────────────────────────

async function lockTask(tx: Tx, taskId: string): Promise<GrowthTask> {
  const rows = rowsFromResult<{ id: string }>(
    await tx.execute(sql`SELECT id FROM growth_tasks WHERE id = ${taskId}::uuid FOR UPDATE`)
  );
  if (!rows.length)
    throw new DomainError("GROWTH_TASK_NOT_FOUND", 404, undefined, "Task not found");
  const [task] = await tx.select().from(growthTasks).where(eq(growthTasks.id, taskId)).limit(1);
  return task;
}

function requireStatus(task: GrowthTask, allowed: readonly string[]): void {
  if (!allowed.includes(task.status)) {
    throw new DomainError("GROWTH_TASK_NOT_ACTIVE", 409, { status: task.status }, "Task is closed");
  }
}

export async function assignTask(
  taskId: string,
  ownerUserId: string | null,
  actorUserId: string
): Promise<GrowthTask> {
  return db.transaction(async (tx) => {
    const task = await lockTask(tx, taskId);
    requireStatus(task, ["open", "in_progress"]);
    if (ownerUserId) {
      const [u] = await tx
        .select({ isAdmin: users.isAdmin })
        .from(users)
        .where(eq(users.id, ownerUserId))
        .limit(1);
      if (!u?.isAdmin) {
        throw new DomainError("GROWTH_OWNER_INVALID", 422, undefined, "Owner must be NR staff");
      }
    }
    const [row] = await tx
      .update(growthTasks)
      .set({ ownerUserId, updatedAt: new Date() })
      .where(eq(growthTasks.id, taskId))
      .returning();
    await tx.insert(growthTaskEvents).values({
      taskId,
      eventType: "assigned",
      actorUserId,
      detail: { from: task.ownerUserId, to: ownerUserId },
    });
    return row;
  });
}

export async function startTask(taskId: string, actorUserId: string): Promise<GrowthTask> {
  return db.transaction(async (tx) => {
    const task = await lockTask(tx, taskId);
    requireStatus(task, ["open"]);
    const [row] = await tx
      .update(growthTasks)
      .set({
        status: "in_progress",
        // Starting a task claims it when nobody owns it.
        ownerUserId: task.ownerUserId ?? actorUserId,
        updatedAt: new Date(),
      })
      .where(eq(growthTasks.id, taskId))
      .returning();
    await tx.insert(growthTaskEvents).values({ taskId, eventType: "started", actorUserId });
    return row;
  });
}

export async function completeTask(
  taskId: string,
  input: TaskCompleteInput,
  actorUserId: string
): Promise<GrowthTask> {
  return db.transaction(async (tx) => {
    const task = await lockTask(tx, taskId);
    requireStatus(task, ["open", "in_progress", "dead"]);
    const now = new Date();
    const [row] = await tx
      .update(growthTasks)
      .set({
        status: "done",
        completedAt: now,
        completedBy: actorUserId,
        outcome: input.outcome,
        note: input.note,
        updatedAt: now,
      })
      .where(eq(growthTasks.id, taskId))
      .returning();
    await tx.insert(growthTaskEvents).values({
      taskId,
      eventType: "completed",
      actorUserId,
      reason: input.note,
      detail: { outcome: input.outcome },
    });
    return row;
  });
}

export async function cancelTask(
  taskId: string,
  reason: string,
  actorUserId: string
): Promise<GrowthTask> {
  return db.transaction(async (tx) => {
    const task = await lockTask(tx, taskId);
    requireStatus(task, ["open", "in_progress", "dead"]);
    const now = new Date();
    const [row] = await tx
      .update(growthTasks)
      .set({
        status: "cancelled",
        completedAt: now,
        completedBy: actorUserId,
        outcome: "cancelled_by_staff",
        note: reason,
        updatedAt: now,
      })
      .where(eq(growthTasks.id, taskId))
      .returning();
    await tx
      .insert(growthTaskEvents)
      .values({ taskId, eventType: "cancelled", actorUserId, reason });
    return row;
  });
}

// ─── Reads ─────────────────────────────────────────────────────────────────

export async function listTasks(q: TaskListQuery, now: Date = new Date()) {
  const conds = [sql`TRUE`];
  if (q.owner === "unassigned") conds.push(sql`t.owner_user_id IS NULL`);
  else if (q.owner) conds.push(sql`t.owner_user_id = ${q.owner}::uuid`);
  if (q.kind) conds.push(sql`t.kind = ${q.kind}`);
  if (q.status) conds.push(sql`t.status = ${q.status}`);
  if (q.due) {
    const { start, end } = dubaiDayRange(now);
    conds.push(sql`t.status IN ('open', 'in_progress', 'dead')`);
    conds.push(
      q.due === "overdue"
        ? sql`t.due_at < ${start.toISOString()}::timestamp`
        : sql`t.due_at < ${end.toISOString()}::timestamp`
    );
  }
  const where = sql.join(conds, sql` AND `);
  const limit = q.limit ?? 50;
  const offset = q.offset ?? 0;
  const rows = rowsFromResult<Record<string, unknown>>(
    await db.execute(sql`
      SELECT t.*, p.legal_name AS prospect_name, c.name AS company_name
      FROM growth_tasks t
      LEFT JOIN growth_prospects p ON p.id = t.prospect_id
      LEFT JOIN companies c ON c.id = t.company_id
      WHERE ${where}
      ORDER BY t.due_at ASC, t.id
      LIMIT ${limit} OFFSET ${offset}`)
  );
  const total = rowsFromResult<{ n: number }>(
    await db.execute(sql`SELECT COUNT(*)::int AS n FROM growth_tasks t WHERE ${where}`)
  )[0]?.n;
  return {
    total: total ?? 0,
    limit,
    offset,
    tasks: rows.map((r) => ({
      id: r.id,
      businessKey: r.business_key,
      kind: r.kind,
      companyId: r.company_id,
      companyName: r.company_name ?? null,
      prospectId: r.prospect_id,
      prospectName: r.prospect_name ?? null,
      ownerUserId: r.owner_user_id,
      dueAt: r.due_at,
      status: r.status,
      attempts: r.attempts,
      nextAttemptAt: r.next_attempt_at,
      lastError: r.last_error,
      completedAt: r.completed_at,
      completedBy: r.completed_by,
      outcome: r.outcome,
      note: r.note,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    })),
  };
}

export async function getTaskDetail(taskId: string) {
  const [task] = await db.select().from(growthTasks).where(eq(growthTasks.id, taskId)).limit(1);
  if (!task) throw new DomainError("GROWTH_TASK_NOT_FOUND", 404, undefined, "Task not found");
  const events = await db
    .select()
    .from(growthTaskEvents)
    .where(eq(growthTaskEvents.taskId, taskId))
    .orderBy(asc(growthTaskEvents.occurredAt), asc(growthTaskEvents.id));
  const [prospect] = task.prospectId
    ? await db
        .select({
          id: growthProspects.id,
          legalName: growthProspects.legalName,
          stage: growthProspects.stage,
        })
        .from(growthProspects)
        .where(eq(growthProspects.id, task.prospectId))
        .limit(1)
    : [];
  const [company] = task.companyId
    ? await db
        .select({ id: companies.id, name: companies.name })
        .from(companies)
        .where(eq(companies.id, task.companyId))
        .limit(1)
    : [];
  return { task, events, prospect: prospect ?? null, company: company ?? null };
}

/** Newest-first event feed for one task (used by tests and the detail screen). */
export async function listTaskEvents(taskId: string) {
  return db
    .select()
    .from(growthTaskEvents)
    .where(eq(growthTaskEvents.taskId, taskId))
    .orderBy(desc(growthTaskEvents.occurredAt));
}
