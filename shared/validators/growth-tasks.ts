/**
 * Growth (C3) task contracts: internal NR admin routes only. Tasks are accountable follow-ups
 * (owner, due date, completion record). Nothing here sends a message.
 */
import { z } from "zod";

export const GROWTH_TASK_KINDS = [
  "setup_24h",
  "migration_escalation_d7",
  "support_check_d14",
  "close_referral_d30",
  "renewal_review_d45",
  "followup_1bd",
] as const;

export const GROWTH_TASK_STATUSES = [
  "open",
  "in_progress",
  "done",
  "cancelled",
  "skipped_not_applicable",
  "dead",
] as const;

/** What happened when a person completed the task. */
export const GROWTH_TASK_OUTCOMES = [
  "completed",
  "reached_customer",
  "no_response",
  "not_needed",
  "escalated",
] as const;

const zId = z.string().uuid();

/** GET /api/internal/growth/tasks */
export const taskListQuerySchema = z.object({
  owner: z.union([zId, z.literal("unassigned")]).optional(),
  kind: z.enum(GROWTH_TASK_KINDS).optional(),
  status: z.enum(GROWTH_TASK_STATUSES).optional(),
  /** today: due by the end of today (Dubai); overdue: due before today. Both only list unfinished tasks. */
  due: z.enum(["today", "overdue"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});
export type TaskListQuery = z.output<typeof taskListQuerySchema>;

/** POST /api/internal/growth/tasks/:taskId/assign (null returns it to the unassigned queue) */
export const taskAssignSchema = z.object({ ownerUserId: zId.nullable() }).strict();
export type TaskAssignInput = z.output<typeof taskAssignSchema>;

/** POST /api/internal/growth/tasks/:taskId/start */
export const taskStartSchema = z.object({}).strict();

/** POST /api/internal/growth/tasks/:taskId/complete (outcome and note are both required) */
export const taskCompleteSchema = z
  .object({
    outcome: z.enum(GROWTH_TASK_OUTCOMES),
    note: z.string().trim().min(3).max(1000),
  })
  .strict();
export type TaskCompleteInput = z.output<typeof taskCompleteSchema>;

/** POST /api/internal/growth/tasks/:taskId/cancel (reason required) */
export const taskCancelSchema = z.object({ reason: z.string().trim().min(3).max(500) }).strict();
export type TaskCancelInput = z.output<typeof taskCancelSchema>;

/** POST /api/internal/growth/tasks/run */
export const taskRunSchema = z.object({}).strict();
