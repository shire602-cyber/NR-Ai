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
import { and, eq, sql } from "drizzle-orm";
import { db, rowsFromResult } from "../db";
import { users } from "../../shared/schema";
import { linkAuthIdentity, type OAuthIdentityProfile } from "./oauth.service";
import { disconnectUserSockets } from "./socket-revocation";

export interface UnverifiedResetResult {
  reset: boolean;
  apiKeysRevoked: number;
  invitationsRevoked: number;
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
      apiKeysRevoked = rowsFromResult(
        await tx.execute(
          sql`UPDATE api_keys SET is_active = false, revoked_at = COALESCE(revoked_at, now())
               WHERE created_by = ${userId} AND revoked_at IS NULL RETURNING id`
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
      invitationsRevoked = a + b;
      await linkAuthIdentity(userId, profile, tx);
      return { reset: true, apiKeysRevoked, invitationsRevoked };
    }
    await linkAuthIdentity(userId, profile, tx);
    return { reset: false, apiKeysRevoked, invitationsRevoked };
  });
  if (result.reset) disconnectUserSockets(userId);
  return result;
}

/**
 * Change-password write that only lands while the hash the caller verified is still stored.
 * False means the row changed meanwhile (for example an OAuth link wiped the password).
 */
export async function changePasswordIfHashUnchanged(
  userId: string,
  expectedHash: string,
  newHash: string
): Promise<boolean> {
  const rows = await db
    .update(users)
    .set({ passwordHash: newHash, passwordChangedAt: new Date() })
    .where(and(eq(users.id, userId), eq(users.passwordHash, expectedHash)))
    .returning({ id: users.id });
  return rows.length > 0;
}
