/**
 * T-1068: the one cleanup for a never-verified account whose mailbox owner has now proved the
 * address (a password-reset link or an OAuth identity). Whatever was set up on the row before that
 * proof is removed in the caller's transaction, which must already hold the users row lock:
 * password, sessions, MFA enrolment and recovery codes, API keys and webhook endpoints the user
 * created, pending invitations the user sent, and company memberships that were granted through
 * invitations the user sent. The user's own memberships and every company and business record stay.
 * Callers disconnect sockets and write audit rows after the commit.
 */
import { sql } from "drizzle-orm";
import { rowsFromResult } from "../db";

/** A drizzle transaction (or the db itself); only `execute` is used. */
export interface ScrubExecutor {
  execute: (query: ReturnType<typeof sql>) => Promise<unknown>;
}

export interface UnverifiedScrubResult {
  apiKeysRevoked: number;
  invitationsRevoked: number;
  webhooksDisabled: number;
  membershipsRemoved: number;
  revokedKeys: Array<{ id: string; companyId: string }>;
}

export async function scrubUnverifiedAccount(
  tx: ScrubExecutor,
  userId: string,
  passwordHash: string
): Promise<UnverifiedScrubResult> {
  await tx.execute(
    sql`UPDATE users SET password_hash = ${passwordHash}, password_changed_at = now(),
            token_version = token_version + 1, mfa_enabled = false, mfa_secret_enc = NULL,
            mfa_pending_secret_enc = NULL, mfa_enrolled_at = NULL, mfa_last_used_step = NULL
         WHERE id = ${userId}`
  );
  await tx.execute(sql`DELETE FROM user_mfa_recovery_codes WHERE user_id = ${userId}`);
  await tx.execute(
    sql`UPDATE refresh_sessions SET revoked_at = now() WHERE user_id = ${userId} AND revoked_at IS NULL`
  );
  const revokedKeys = rowsFromResult<{ id: string; company_id: string }>(
    await tx.execute(
      sql`UPDATE api_keys SET is_active = false, revoked_at = COALESCE(revoked_at, now())
           WHERE created_by = ${userId} AND revoked_at IS NULL RETURNING id, company_id`
    )
  ).map((k) => ({ id: k.id, companyId: k.company_id }));
  const webhooksDisabled = rowsFromResult(
    await tx.execute(
      sql`UPDATE webhook_endpoints SET is_active = false
           WHERE created_by = ${userId} AND is_active RETURNING id`
    )
  ).length;
  const a = rowsFromResult(
    await tx.execute(
      sql`UPDATE invitations SET status = 'revoked'
           WHERE invited_by = ${userId} AND status = 'pending' RETURNING id`
    )
  ).length;
  const b = rowsFromResult(
    await tx.execute(
      sql`UPDATE company_invitations SET status = 'revoked', revoked_at = now()
           WHERE invited_by = ${userId} AND status = 'pending' RETURNING id`
    )
  ).length;
  const membershipsRemoved = rowsFromResult(
    await tx.execute(
      sql`DELETE FROM company_users cu
           USING company_invitations ci
           WHERE ci.invited_by = ${userId} AND ci.status = 'accepted'
             AND ci.company_id = cu.company_id AND ci.accepted_user_id = cu.user_id
             AND cu.user_id <> ${userId}
           RETURNING cu.id`
    )
  ).length;
  return {
    apiKeysRevoked: revokedKeys.length,
    invitationsRevoked: a + b,
    webhooksDisabled,
    membershipsRemoved,
    revokedKeys,
  };
}
