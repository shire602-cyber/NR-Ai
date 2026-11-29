// C3 dispatch gate. Slice 1 NEVER sends: nothing here enqueues an email, WhatsApp or SMS. `canDispatch`
// is the single decision any later sender must call before it enqueues anything, and every blocked
// attempt leaves a `dispatch_blocked` task event so the block is visible.
//
// Checks, in order (the first failure wins):
//   1. SENDING_NOT_AUTHORIZED  no authorized sending configuration for the channel. The codebase has
//      no per-channel operator/connector "sending authorized" switch (connectors/oauth.ts is OAuth
//      plumbing; WhatsApp is deep links only; email goes through the outbox with provider keys that
//      mean "capable", not "authorized"), so authorization is an explicit env allow-list
//      GROWTH_SENDING_AUTHORIZED_CHANNELS (comma list of email|whatsapp|sms), default EMPTY = off.
//   2. QUIET_HOURS             Dubai time. Default 21:00-08:00 every day AND all of Saturday and
//      Sunday (UAE weekend). Configurable: GROWTH_QUIET_HOURS="HH:MM-HH:MM", GROWTH_QUIET_WEEKENDS.
//   3. DUPLICATE_DISPATCH      this business key was already dispatched on this channel.
//   4. RECIPIENT_SUPPRESSED    C1 isSuppressed() for the recipient (the single suppression gate).
//   5. Operator outbound limits: none exist in the codebase today (searched server/ and shared/ for
//      outbound/daily-cap/send-limit settings: only the outbox retry/dead-letter policy and the public
//      enquiry rate limit exist, neither is an operator send cap). Gap: documented, not invented.

import { and, eq } from "drizzle-orm";
import { db } from "../../db";
import { growthTaskEvents, growthTasks, type GrowthTask } from "../../../shared/schema";
import { dubaiParts, isUaeWeekend } from "./dubai-time";
import { isSuppressed, type ContactRef } from "./prospect-suppression";

export const DISPATCH_CHANNELS = ["email", "whatsapp", "sms"] as const;
export type DispatchChannel = (typeof DISPATCH_CHANNELS)[number];

export type DispatchBlockCode =
  | "SENDING_NOT_AUTHORIZED"
  | "QUIET_HOURS"
  | "DUPLICATE_DISPATCH"
  | "RECIPIENT_SUPPRESSED";

export type DispatchDecision =
  | { allowed: true }
  | { allowed: false; code: DispatchBlockCode; reason: string };

export interface DispatchConfig {
  authorizedChannels: DispatchChannel[];
  /** Minutes after Dubai midnight; the window wraps midnight when start > end. */
  quietStartMin: number;
  quietEndMin: number;
  quietWeekends: boolean;
}

export const DEFAULT_QUIET_START = "21:00";
export const DEFAULT_QUIET_END = "08:00";

function parseHm(v: string): number | null {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(v.trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** Reads the env; any malformed value falls back to the safe default (nothing authorized, quiet). */
export function readDispatchConfig(
  env: Record<string, string | undefined> = process.env
): DispatchConfig {
  const authorized = (env.GROWTH_SENDING_AUTHORIZED_CHANNELS ?? "")
    .split(",")
    .map((c) => c.trim().toLowerCase())
    .filter((c): c is DispatchChannel => (DISPATCH_CHANNELS as readonly string[]).includes(c));
  const window = (env.GROWTH_QUIET_HOURS ?? `${DEFAULT_QUIET_START}-${DEFAULT_QUIET_END}`).split(
    "-"
  );
  let start = parseHm(window[0] ?? "");
  let end = parseHm(window[1] ?? "");
  if (window.length !== 2 || start === null || end === null || start === end) {
    start = parseHm(DEFAULT_QUIET_START);
    end = parseHm(DEFAULT_QUIET_END);
  }
  return {
    authorizedChannels: authorized,
    quietStartMin: start as number,
    quietEndMin: end as number,
    quietWeekends: (env.GROWTH_QUIET_WEEKENDS ?? "true").toLowerCase() !== "false",
  };
}

export function isQuietTime(at: Date, cfg: DispatchConfig): boolean {
  if (cfg.quietWeekends && isUaeWeekend(at)) return true;
  const p = dubaiParts(at);
  const minute = p.hour * 60 + p.minute;
  return cfg.quietStartMin < cfg.quietEndMin
    ? minute >= cfg.quietStartMin && minute < cfg.quietEndMin
    : minute >= cfg.quietStartMin || minute < cfg.quietEndMin;
}

export interface DispatchContext {
  now?: Date;
  config?: DispatchConfig;
  recipient?: ContactRef;
}

type TaskRef = Pick<GrowthTask, "id" | "businessKey">;

export async function canDispatch(
  task: TaskRef,
  channel: DispatchChannel,
  ctx: DispatchContext = {}
): Promise<DispatchDecision> {
  const cfg = ctx.config ?? readDispatchConfig();
  const now = ctx.now ?? new Date();

  if (!cfg.authorizedChannels.includes(channel)) {
    return {
      allowed: false,
      code: "SENDING_NOT_AUTHORIZED",
      reason: `No authorized sending configuration for ${channel}.`,
    };
  }
  if (isQuietTime(now, cfg)) {
    return { allowed: false, code: "QUIET_HOURS", reason: "Inside Dubai quiet hours." };
  }
  const prior = await db
    .select({ id: growthTaskEvents.id, detail: growthTaskEvents.detail })
    .from(growthTaskEvents)
    .where(and(eq(growthTaskEvents.taskId, task.id), eq(growthTaskEvents.eventType, "dispatched")));
  if (prior.some((e) => (e.detail as { channel?: string } | null)?.channel === channel)) {
    return {
      allowed: false,
      code: "DUPLICATE_DISPATCH",
      reason: `${task.businessKey} was already dispatched on ${channel}.`,
    };
  }
  if (ctx.recipient && (await isSuppressed(ctx.recipient))) {
    return {
      allowed: false,
      code: "RECIPIENT_SUPPRESSED",
      reason: "The recipient opted out or is suppressed.",
    };
  }
  return { allowed: true };
}

/**
 * Evaluate the gate for a stored task and record a `dispatch_blocked` event when it blocks. Returns the
 * decision only: an allowed decision still enqueues nothing in slice 1.
 */
export async function attemptDispatch(
  taskId: string,
  channel: DispatchChannel,
  ctx: DispatchContext = {}
): Promise<DispatchDecision | null> {
  const [task] = await db.select().from(growthTasks).where(eq(growthTasks.id, taskId)).limit(1);
  if (!task) return null;
  const decision = await canDispatch(task, channel, ctx);
  if (!decision.allowed) {
    await db.insert(growthTaskEvents).values({
      taskId,
      eventType: "dispatch_blocked",
      actorKind: "system",
      reason: decision.reason,
      detail: { channel, code: decision.code },
    });
  }
  return decision;
}
