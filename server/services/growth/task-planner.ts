// C3 pure planner: which acquisition tasks should exist for a company (lifecycle) or a prospect
// (referral follow-up), and which open tasks must be closed or cancelled. No database access: the
// C2 ledger events / C1 prospect facts go in, a plan comes out, so every decision can be re-derived.
//
// Anchors (documented because the owner asked which event each checkpoint hangs on):
//   setup_24h               payment_cleared (earliest LIVE payment) + 24h; applies while there is still
//                           no first_eligible_action.
//   migration_escalation_d7 payment_cleared (earliest LIVE payment) + 7 days; applies while there is
//                           still no first_eligible_action. When the action already exists at the
//                           checkpoint the row is recorded as skipped_not_applicable.
//   support_check_d14       ACTIVATION (the later of payment and first action: C2 firstActivation
//   close_referral_d30      .activatedAt) + 14 / 30 / 45 days; applies only while the company is
//   renewal_review_d45      still active (not lost, reversed or excluded).
//   followup_1bd            the referral touch's received_at + 1 UAE business day.
//
// Tasks are created only once their checkpoint has arrived (due_at <= now) and only within
// LIFECYCLE_LOOKBACK_DAYS of it, so the first run after deploy does not flood the queue with
// checkpoints of customers who activated long ago.

import { addDays, addHours, addUaeBusinessDays } from "./dubai-time";
import { reduceEntityTimeline, type TimelineEvent } from "./activation-timeline";

export const LIFECYCLE_KINDS = [
  "setup_24h",
  "migration_escalation_d7",
  "support_check_d14",
  "close_referral_d30",
  "renewal_review_d45",
] as const;
export type LifecycleKind = (typeof LIFECYCLE_KINDS)[number];
export const TASK_KINDS = [...LIFECYCLE_KINDS, "followup_1bd"] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

export const TASK_STATUSES = [
  "open",
  "in_progress",
  "done",
  "cancelled",
  "skipped_not_applicable",
  "dead",
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const LIVE_TASK_STATUSES: readonly TaskStatus[] = ["open", "in_progress"];

export const LIFECYCLE_LOOKBACK_DAYS = 90;

/** Referral channels whose touch earns a one-business-day follow-up. */
export const REFERRAL_SOURCES = ["abc_crm", "nr_referral", "practice_referral"] as const;

export function lifecycleKey(kind: LifecycleKind, companyId: string): string {
  return `lifecycle:${kind}:${companyId}`;
}
export function followupKey(prospectId: string, touchId: string): string {
  return `prospect:followup_1bd:${prospectId}:${touchId}`;
}

export interface PlannedTask {
  businessKey: string;
  kind: TaskKind;
  dueAt: Date;
  /** open normally; skipped_not_applicable when the checkpoint arrived with its condition false. */
  status: "open" | "skipped_not_applicable";
  reason: string | null;
}

export interface PlannedClose {
  businessKey: string;
  /** auto_close: the condition resolved (skipped_not_applicable). cancel: the subject was reversed. */
  mode: "auto_close" | "cancel";
  reason: string;
}

export interface TaskPlan {
  create: PlannedTask[];
  close: PlannedClose[];
}

export interface ExistingTask {
  businessKey: string;
  status: TaskStatus;
}

export interface LifecycleInput {
  companyId: string;
  /** production | staff_demo | sandbox | internal_test */
  classification: string;
  events: TimelineEvent[];
  existing: ExistingTask[];
}

const isLive = (t: ExistingTask) => LIVE_TASK_STATUSES.includes(t.status);

/** Due time per lifecycle kind, or null when its anchor does not exist (or no longer holds). */
export function lifecycleDueAt(
  kind: LifecycleKind,
  anchors: { paymentAt: Date | null; activatedAt: Date | null }
): Date | null {
  switch (kind) {
    case "setup_24h":
      return anchors.paymentAt ? addHours(anchors.paymentAt, 24) : null;
    case "migration_escalation_d7":
      return anchors.paymentAt ? addDays(anchors.paymentAt, 7) : null;
    case "support_check_d14":
      return anchors.activatedAt ? addDays(anchors.activatedAt, 14) : null;
    case "close_referral_d30":
      return anchors.activatedAt ? addDays(anchors.activatedAt, 30) : null;
    case "renewal_review_d45":
      return anchors.activatedAt ? addDays(anchors.activatedAt, 45) : null;
  }
}

export function planLifecycleTasks(input: LifecycleInput, now: Date): TaskPlan {
  const plan: TaskPlan = { create: [], close: [] };
  const existing = new Map(input.existing.map((t) => [t.businessKey, t]));

  if (input.classification !== "production") {
    for (const t of input.existing) {
      if (isLive(t)) {
        plan.close.push({
          businessKey: t.businessKey,
          mode: "cancel",
          reason: `Company is classified ${input.classification}; it never counts toward growth.`,
        });
      }
    }
    return plan;
  }

  const timeline = reduceEntityTimeline(input.events);
  const active = timeline.state === "active";
  const activatedAt = active ? (timeline.firstActivation?.activatedAt ?? null) : null;
  const anchors = { paymentAt: timeline.livePaymentAt, activatedAt };
  const lookbackMs = LIFECYCLE_LOOKBACK_DAYS * 86_400_000;
  const actionExists = timeline.firstActionAt !== null;

  for (const kind of LIFECYCLE_KINDS) {
    const key = lifecycleKey(kind, input.companyId);
    const prior = existing.get(key);
    const dueAt = lifecycleDueAt(kind, anchors);
    const preActivation = kind === "setup_24h" || kind === "migration_escalation_d7";

    // The anchor is gone: cancel (refund, reversal, loss, exclusion).
    if (dueAt === null) {
      if (prior && isLive(prior)) {
        plan.close.push({
          businessKey: key,
          mode: "cancel",
          reason: preActivation
            ? "The payment was refunded or reversed, or the entity was lost."
            : "The activation was reversed, lost or excluded.",
        });
      }
      continue;
    }

    if (prior) {
      if (preActivation && isLive(prior) && actionExists) {
        plan.close.push({
          businessKey: key,
          mode: "auto_close",
          reason: "A first action has been recorded, so this follow-up is no longer needed.",
        });
      }
      continue;
    }

    if (dueAt.getTime() > now.getTime()) continue; // checkpoint not reached yet
    if (now.getTime() - dueAt.getTime() > lookbackMs) continue; // stale: never backfill

    if (preActivation && actionExists) {
      // The condition ("still no first action") is already false: record why there is no work.
      plan.create.push({
        businessKey: key,
        kind,
        dueAt,
        status: "skipped_not_applicable",
        reason: "A first action was recorded, so no setup follow-up is needed.",
      });
    } else {
      plan.create.push({ businessKey: key, kind, dueAt, status: "open", reason: null });
    }
  }
  return plan;
}

export interface FollowupInput {
  prospectId: string;
  touchId: string;
  touchSource: string;
  touchReceivedAt: Date;
  /** Prospect facts at plan time. */
  stage: string;
  suppressed: boolean;
  merged: boolean;
  existing: ExistingTask | null;
}

/** Why a follow-up is no longer needed, or null while it still is. */
export function followupResolution(p: {
  stage: string;
  suppressed: boolean;
  merged: boolean;
}): string | null {
  if (p.merged) return "The prospect was merged into another record.";
  if (p.suppressed) return "The prospect opted out.";
  if (p.stage !== "new") return `The prospect moved to stage ${p.stage}.`;
  return null;
}

export function planFollowup(input: FollowupInput, now: Date): TaskPlan {
  const plan: TaskPlan = { create: [], close: [] };
  if (!(REFERRAL_SOURCES as readonly string[]).includes(input.touchSource)) return plan;
  const key = followupKey(input.prospectId, input.touchId);
  const resolution = followupResolution(input);
  if (input.existing) {
    if (isLive(input.existing) && resolution) {
      plan.close.push({ businessKey: key, mode: "auto_close", reason: resolution });
    }
    return plan;
  }
  // A referral that is already worked (or gone) when first seen needs no follow-up row.
  if (resolution) return plan;
  const dueAt = addUaeBusinessDays(input.touchReceivedAt, 1);
  if (now.getTime() - dueAt.getTime() > LIFECYCLE_LOOKBACK_DAYS * 86_400_000) return plan; // stale
  plan.create.push({
    businessKey: key,
    kind: "followup_1bd",
    dueAt,
    status: "open",
    reason: null,
  });
  return plan;
}
