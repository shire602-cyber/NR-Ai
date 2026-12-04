/**
 * T-361: scheduler-driven customer-facing email must respect sender email verification.
 *
 * The route gate (VERIFIED_EMAIL_RULES in policy.ts) is path-level, so sends made by the
 * scheduler (dunning, scheduled report delivery, recurring-invoice auto-send) never reach it.
 * This helper applies the same decision (`emailVerificationState`: verified flag, grace period,
 * provider configured, EMAIL_VERIFICATION_ENFORCE) to a company instead of a request.
 *
 * Identity: the record's creator when it has one (a report-delivery subscription's
 * `created_by`), else an in-force direct owner (`getCompanyOwnerUserIds`), else a direct member, else the oldest
 * practice-linked member (`resolveCompanySendGateUserId`; never a firm owner or portal user).
 * Dunning settings and recurring templates do not store a creator, so they use the owner. A company with no resolvable actor is not blocked: there is no account to hold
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
  if (!opts.creatorUserId) {
    // No creator: any in-force owner who is unrestricted lets the send through, so the outcome
    // does not depend on which owner a LIMIT 1 lookup happens to return.
    const owners = await storage.getCompanyOwnerUserIds(companyId);
    if (owners.length > 0) {
      let first: ScheduledSendDecision | null = null;
      for (const ownerId of owners) {
        const decision = await decisionForUser(ownerId);
        if (decision.allowed) return decision;
        first ??= decision;
      }
      return first as ScheduledSendDecision;
    }
  }
  // No in-force direct owner (T-430): a direct member, else the oldest practice-linked member
  // (its verification is checked, never skipped), never a firm owner.
  return decisionForUser(
    opts.creatorUserId || (await storage.resolveCompanySendGateUserId(companyId))
  );
}

async function decisionForUser(userId: string | null): Promise<ScheduledSendDecision> {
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
