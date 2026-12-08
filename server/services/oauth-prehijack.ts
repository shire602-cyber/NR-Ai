/**
 * T-572: OAuth linking onto an unverified account.
 *
 * An unverified user row may have been registered by someone who does not own the mailbox. When
 * the provider proves the mailbox and links to that row, everything the registrant could have
 * planted on it is removed in ONE transaction that holds the users row lock: the password,
 * sessions, MFA enrolment and recovery codes, API keys the user created and pending invitations
 * the user sent. Company memberships are deliberately kept (the row may be the genuine owner who
 * never clicked verify). Callers must not hold a transaction around this: it opens its own.
 */
import { and, eq, isNull, sql } from "drizzle-orm";
import { db, rowsFromResult } from "../db";
import { refreshSessions, users } from "../../shared/schema";
import { linkAuthIdentity, type OAuthIdentityProfile } from "./oauth.service";
import { recordAudit } from "./audit.service";
import { disconnectUserSockets } from "./socket-revocation";
import { createLogger } from "../config/logger";

const log = createLogger("oauth-prehijack");

export interface UnverifiedResetResult {
  reset: boolean;
  apiKeysRevoked: number;
  invitationsRevoked: number;
  revokedKeys: Array<{ id: string; companyId: string }>;
}

export async function resetUnverifiedAccountAndLink(
  userId: string,
  profile: OAuthIdentityProfile,
  unusablePasswordHash: string
): Promise<UnverifiedResetResult> {
  const result = await db.transaction(async (tx): Promise<UnverifiedResetResult> => {
    const [locked] = await tx
      .select({ emailVerified: users.emailVerified })
      .from(users)
      .where(eq(users.id, userId))
      .for("update");
    let apiKeysRevoked = 0;
    let revokedKeys: Array<{ id: string; companyId: string }> = [];
    let invitationsRevoked = 0;
    // Verified in the meantime: nothing to scrub, link as for any verified account.
    if (locked && !locked.emailVerified) {
      await tx.execute(
        sql`UPDATE users SET password_hash = ${unusablePasswordHash}, password_changed_at = now(),
                token_version = token_version + 1, mfa_enabled = false, mfa_secret_enc = NULL,
                mfa_pending_secret_enc = NULL, mfa_enrolled_at = NULL, mfa_last_used_step = NULL
             WHERE id = ${userId}`
      );
      await tx.execute(sql`DELETE FROM user_mfa_recovery_codes WHERE user_id = ${userId}`);
      await tx.execute(
        sql`UPDATE refresh_sessions SET revoked_at = now() WHERE user_id = ${userId} AND revoked_at IS NULL`
      );
      revokedKeys = rowsFromResult<{ id: string; company_id: string }>(
        await tx.execute(
          sql`UPDATE api_keys SET is_active = false, revoked_at = COALESCE(revoked_at, now())
               WHERE created_by = ${userId} AND revoked_at IS NULL RETURNING id, company_id`
        )
      ).map((k) => ({ id: k.id, companyId: k.company_id }));
      apiKeysRevoked = revokedKeys.length;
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
      invitationsRevoked = a + b;
      await linkAuthIdentity(userId, profile, tx);
      return { reset: true, apiKeysRevoked, invitationsRevoked, revokedKeys };
    }
    await linkAuthIdentity(userId, profile, tx);
    return { reset: false, apiKeysRevoked, invitationsRevoked, revokedKeys };
  });
  if (result.reset) {
    disconnectUserSockets(userId);
    // Outside the transaction: recordAudit uses the pool.
    for (const key of result.revokedKeys) {
      // The reset has committed: an audit failure must not fail the OAuth callback.
      try {
        await recordAudit({
          userId: null,
          companyId: key.companyId,
          action: "api_key.revoke",
          entityType: "api_key",
          entityId: key.id,
          extra: { reason: "oauth_link_unverified_reset", creatorId: userId },
        });
      } catch (error) {
        log.error({ error, keyId: key.id }, "api_key.revoke audit failed after OAuth reset");
      }
    }
  }
  return result;
}

/**
 * Change-password write in one statement and one transaction: the hash, the token version bump
 * and the refresh-session revoke land together, and only while the hash the caller verified is
 * still stored. Returns the new token version (issue the new tokens with it, never a re-read),
 * or null when the row changed meanwhile (for example an OAuth link wiped the password).
 */
export async function changePasswordIfHashUnchanged(
  userId: string,
  expectedHash: string,
  newHash: string
): Promise<number | null> {
  const version = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(users)
      .set({
        passwordHash: newHash,
        passwordChangedAt: new Date(),
        tokenVersion: sql`${users.tokenVersion} + 1`,
      })
      .where(and(eq(users.id, userId), eq(users.passwordHash, expectedHash)))
      .returning({ tokenVersion: users.tokenVersion });
    if (!row) return null;
    await tx
      .update(refreshSessions)
      .set({ revokedAt: new Date() })
      .where(and(eq(refreshSessions.userId, userId), isNull(refreshSessions.revokedAt)));
    return row.tokenVersion;
  });
  if (version !== null) disconnectUserSockets(userId);
  return version;
}
