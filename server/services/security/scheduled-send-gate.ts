/**
 * T-361: scheduler-driven customer-facing email must respect sender email verification.
 *
 * The route gate (VERIFIED_EMAIL_RULES in policy.ts) is path-level, so sends made by the
 * scheduler (dunning, scheduled report delivery, recurring-invoice auto-send) never reach it.
 * This helper applies the same decision (`emailVerificationState`: verified flag, grace period,
 * provider configured, EMAIL_VERIFICATION_ENFORCE) to a company instead of a request.
 *
 * Identity: the record's creator when it has one (a report-delivery subscription's
 * `created_by`), else the company owner (`storage.resolveCompanyActorUserId`: owner, then any
 * member). Dunning settings and recurring templates do not store a creator, so they use the
 * owner. A company with no resolvable actor is not blocked: there is no account to hold
 * responsible, and the route gate would not have fired either.
 */
import { storage } from "../../storage";
import { recordAudit } from "../audit.service";
import { emailVerificationState } from "./policy";
import { sql } from "./sql";

export interface ScheduledSendDecision {
  allowed: boolean;
  /** The account whose verification was checked (null when none could be resolved). */
  userId: string | null;
  /** When blocked: the end of the grace period, for the audit trail. */
  graceEndsAt?: string | null;
}

export async function canCompanySendExternalEmail(
  companyId: string,
  opts: { creatorUserId?: string | null } = {}
): Promise<ScheduledSendDecision> {
  const userId = opts.creatorUserId || (await storage.resolveCompanyActorUserId(companyId));
  if (!userId) return { allowed: true, userId: null };
  const { rows } = await sql<{ email_verified: boolean; created_at: Date }>(
    `SELECT email_verified, created_at FROM users WHERE id = $1`,
    [userId]
  );
  const user = rows[0];
  if (!user) return { allowed: true, userId };
  const state = emailVerificationState({
    emailVerified: user.email_verified,
    createdAt: user.created_at,
  });
  return state.restricted
    ? { allowed: false, userId, graceEndsAt: state.graceEndsAt }
    : { allowed: true, userId };
}

/** Record that a scheduled customer email was skipped (system actor; the job carries on). */
export async function auditScheduledSendBlocked(args: {
  companyId: string;
  decision: ScheduledSendDecision;
  source: "dunning" | "report_delivery" | "recurring_invoice";
  entityType: string;
  entityId: string;
}): Promise<void> {
  await recordAudit({
    companyId: args.companyId,
    action: "email.scheduled_send_blocked_unverified",
    entityType: args.entityType,
    entityId: args.entityId,
    extra: {
      automated: true,
      source: args.source,
      checkedUserId: args.decision.userId,
      graceEndsAt: args.decision.graceEndsAt ?? null,
    },
  });
}
