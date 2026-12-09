// T-719: tell the company owner when the month's AI credits reach 80% and 100% of the plan's
// allowance. At most once per company, month and threshold: the notification's event key
// (`ai.allowance:<companyId>:<yyyy-mm>:<80|100>`) is unique per user, so a retry, a request that
// released its reserved credit, or two requests crossing the line together send one notice. The
// in-app row and the email (durable outbox, only when a provider is configured) go through the
// notification engine, which also honours the owner's notification preferences.

import { createLogger } from "../../config/logger";
import { notificationCopy } from "../../../shared/server-copy";

const log = createLogger("ai-allowance-notice");

export type AiAllowanceThreshold = 80 | 100;

/** The threshold the month's usage has reached (the highest one), or null below 80%. */
export function allowanceThreshold(used: number, limit: number): AiAllowanceThreshold | null {
  if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(used)) return null;
  if (used >= limit) return 100;
  if (used >= Math.ceil(limit * 0.8)) return 80;
  return null;
}

/** Idempotency key of one notice (the engine prefixes the event type). */
export function allowanceEventKey(
  companyId: string,
  period: string,
  threshold: AiAllowanceThreshold
): string {
  return `${companyId}:${period}:${threshold}`;
}

/**
 * Send the 80% / 100% notice when `used` has reached a threshold. Best effort: never throws
 * (a failed notice must not fail the AI request that triggered it).
 */
export async function notifyAiAllowance(input: {
  companyId: string;
  used: number;
  limit: number;
  /** "YYYY-MM" (UAE), from usagePeriod(). */
  period: string;
}): Promise<AiAllowanceThreshold | null> {
  const threshold = allowanceThreshold(input.used, input.limit);
  if (threshold === null) return null;
  try {
    const { storage } = await import("../../storage");
    const ownerUserId = await storage.resolveCompanyActorUserId(input.companyId);
    if (!ownerUserId) return null;
    const { notify } = await import("../notification-engine.service");
    const reached = threshold === 100;
    await notify({
      companyId: input.companyId,
      type: "ai.allowance",
      entityId: input.companyId,
      eventKey: allowanceEventKey(input.companyId, input.period, threshold),
      userIds: [ownerUserId],
      priority: reached ? "high" : "normal",
      relatedEntityType: "company",
      actionUrl: "/subscription",
      ...notificationCopy(
        reached ? "notification.aiAllowanceReached.title" : "notification.aiAllowanceNear.title",
        reached
          ? "notification.aiAllowanceReached.message"
          : "notification.aiAllowanceNear.message",
        { used: String(Math.min(input.used, input.limit)), limit: String(input.limit) }
      ),
    });
    return threshold;
  } catch (err) {
    log.warn({ err: (err as Error).message }, "Could not send the AI allowance notice");
    return null;
  }
}
