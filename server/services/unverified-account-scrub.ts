/**
 * T-1068: the one cleanup for a never-verified account whose mailbox owner has now proved the
 * address (a password-reset link or an OAuth identity). "Unverified" is also true for genuine
 * accounts (invited, hand-onboarded), so everything here is either a credential change that the
 * real owner does anyway or a reversible suspension; nothing the owner built is deleted:
 *   - new password, sessions and token version, reset and verification tokens;
 *   - pending invitations the user sent (company, admin, customer-portal, firm roster);
 *   - OAuth identities whose provider email differs from the account's email;
 *   - API keys, webhook endpoints and report subscriptions the user created are suspended
 *     (`is_active` / `enabled` = false, `revoked_at` left null) so they can be switched back on;
 *   - MFA enrolment and company memberships are KEPT; memberships granted through invitations the
 *     user sent are listed for review in the security event and the per-company audit rows.
 * The caller's transaction must already hold the users row lock. Sockets and audit rows follow
 * the commit (`afterUnverifiedScrub`).
 */
import { sql } from "drizzle-orm";
import { rowsFromResult } from "../db";
import { recordAudit } from "./audit.service";
import { disconnectUserSockets } from "./socket-revocation";
import { createLogger } from "../config/logger";
import { getEnv } from "../config/env";
import { db } from "../db";
import { eq } from "drizzle-orm";
import { users } from "../../shared/schema";
import { buildAccountRecoveryNoticeEmail, sendEmail } from "./email.service";

const log = createLogger("unverified-scrub");

/** A drizzle transaction; only `execute` is used. */
export interface ScrubExecutor {
  execute: (query: ReturnType<typeof sql>) => Promise<unknown>;
}

export interface ScrubAuditEntry {
  companyId: string;
  action: string;
  entityType: string;
  entityId: string | null;
  extra?: Record<string, unknown>;
}

export interface MembershipToReview {
  companyId: string;
  userId: string;
  role: string;
}

export interface UnverifiedScrubResult {
  apiKeysSuspended: number;
  webhooksSuspended: number;
  reportSubscriptionsSuspended: number;
  invitationsRevoked: number;
  identitiesRemoved: number;
  /** The account had MFA enrolled and it was left in place. */
  mfaKept: boolean;
  membershipsToReview: MembershipToReview[];
  audit: ScrubAuditEntry[];
}

export const NOTHING_SCRUBBED: UnverifiedScrubResult = {
  apiKeysSuspended: 0,
  webhooksSuspended: 0,
  reportSubscriptionsSuspended: 0,
  invitationsRevoked: 0,
  identitiesRemoved: 0,
  mfaKept: false,
  membershipsToReview: [],
  audit: [],
};

type Row = Record<string, string | null>;

export async function scrubUnverifiedAccount(
  tx: ScrubExecutor,
  userId: string,
  passwordHash: string
): Promise<UnverifiedScrubResult> {
  const audit: ScrubAuditEntry[] = [];
  const rows = async (q: ReturnType<typeof sql>) => rowsFromResult<Row>(await tx.execute(q));
  const note = (
    list: Row[],
    action: string,
    entityType: string,
    companyKey: string,
    idKey = "id"
  ) => {
    for (const r of list) {
      if (r[companyKey]) {
        audit.push({
          companyId: r[companyKey]!,
          action,
          entityType,
          entityId: r[idKey] ?? null,
        });
      }
    }
  };

  await tx.execute(
    sql`UPDATE users SET password_hash = ${passwordHash}, password_changed_at = now(),
            token_version = token_version + 1
         WHERE id = ${userId}`
  );
  await tx.execute(sql`DELETE FROM password_reset_tokens WHERE user_id = ${userId}`);
  await tx.execute(sql`DELETE FROM email_verification_tokens WHERE user_id = ${userId}`);
  await tx.execute(
    sql`UPDATE refresh_sessions SET revoked_at = now() WHERE user_id = ${userId} AND revoked_at IS NULL`
  );

  const keys = await rows(
    sql`UPDATE api_keys SET is_active = false
         WHERE created_by = ${userId} AND is_active AND revoked_at IS NULL
         RETURNING id, company_id`
  );
  note(keys, "api_key.suspend", "api_key", "company_id");
  const hooks = await rows(
    sql`UPDATE webhook_endpoints SET is_active = false
         WHERE created_by = ${userId} AND is_active RETURNING id, company_id`
  );
  note(hooks, "webhook.suspend", "webhook_endpoint", "company_id");
  const subs = await rows(
    sql`UPDATE company_report_delivery_subscriptions SET enabled = false, updated_at = now()
         WHERE created_by = ${userId} AND enabled RETURNING id, company_id`
  );
  note(subs, "report_delivery.suspend", "report_delivery_subscription", "company_id");

  const adminInv = await rows(
    sql`UPDATE invitations SET status = 'revoked'
         WHERE invited_by = ${userId} AND status = 'pending' RETURNING id, company_id`
  );
  const teamInv = await rows(
    sql`UPDATE company_invitations SET status = 'revoked', revoked_at = now()
         WHERE invited_by = ${userId} AND status = 'pending' RETURNING id, company_id`
  );
  const portalInv = await rows(
    sql`UPDATE customer_portal_invitations SET status = 'revoked', revoked_at = now(), updated_at = now()
         WHERE invited_by = ${userId} AND status = 'pending' RETURNING id, company_id`
  );
  const firmInv = await rows(
    sql`UPDATE firm_member_invitations SET status = 'revoked', revoked_at = now()
         WHERE invited_by = ${userId} AND status = 'invited' RETURNING id`
  );
  note(adminInv, "invitation.revoke", "invitation", "company_id");
  note(teamInv, "invitation.revoke", "company_invitation", "company_id");
  note(portalInv, "invitation.revoke", "customer_portal_invitation", "company_id");

  const identities = await rows(
    sql`DELETE FROM auth_identities ai USING users u
         WHERE ai.user_id = ${userId} AND u.id = ai.user_id
           AND lower(btrim(ai.provider_email)) <> lower(btrim(u.email))
         RETURNING ai.id`
  );

  const [mfa] = await rows(sql`SELECT mfa_enabled FROM users WHERE id = ${userId}`);
  const members = await rows(
    sql`SELECT DISTINCT cu.company_id, cu.user_id, cu.role
          FROM company_users cu
          JOIN company_invitations ci
            ON ci.company_id = cu.company_id AND ci.accepted_user_id = cu.user_id
         WHERE ci.invited_by = ${userId} AND ci.status = 'accepted' AND cu.user_id <> ${userId}`
  );
  const membershipsToReview = members.map((m) => ({
    companyId: m.company_id!,
    userId: m.user_id!,
    role: m.role ?? "",
  }));
  for (const m of membershipsToReview) {
    audit.push({
      companyId: m.companyId,
      action: "team.membership_review",
      entityType: "company_user",
      entityId: m.userId,
      extra: { role: m.role },
    });
  }

  return {
    apiKeysSuspended: keys.length,
    webhooksSuspended: hooks.length,
    reportSubscriptionsSuspended: subs.length,
    invitationsRevoked: adminInv.length + teamInv.length + portalInv.length + firmInv.length,
    identitiesRemoved: identities.length,
    mfaKept: String(mfa?.mfa_enabled) === "true",
    membershipsToReview,
    audit,
  };
}

/** Email the owner that integrations were paused (outbox; only when something was suspended). */
async function notifySuspension(userId: string): Promise<void> {
  const [user] = await db
    .select({ email: users.email, name: users.name })
    .from(users)
    .where(eq(users.id, userId));
  if (!user) return;
  const env = getEnv();
  const base = (env.FRONTEND_URL || env.AUTH_PUBLIC_URL || "").replace(/\/+$/, "");
  const built = buildAccountRecoveryNoticeEmail(`${base}/developer-settings`, user.name);
  await sendEmail(user.email, built.subject, built.text, {
    html: built.html,
    category: "security",
    relatedEntityType: "user",
    relatedEntityId: userId,
  });
}

/** After the commit: drop live sockets, write the per-company audit rows and the notice (best effort). */
export async function afterUnverifiedScrub(
  userId: string,
  result: UnverifiedScrubResult,
  reason: string
): Promise<void> {
  disconnectUserSockets(userId);
  for (const entry of result.audit) {
    try {
      await recordAudit({
        userId: null,
        companyId: entry.companyId,
        action: entry.action,
        entityType: entry.entityType,
        entityId: entry.entityId ?? undefined,
        extra: { ...entry.extra, reason, accountId: userId },
      });
    } catch (error) {
      log.error({ error, action: entry.action }, "audit write failed after account recovery");
    }
  }
  if (
    result.apiKeysSuspended + result.webhooksSuspended + result.reportSubscriptionsSuspended >
    0
  ) {
    try {
      await notifySuspension(userId);
    } catch (error) {
      log.error({ error }, "suspension notice failed after account recovery");
    }
  }
}
