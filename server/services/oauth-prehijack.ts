/**
 * T-572: OAuth linking onto an unverified account.
 *
 * An unverified user row may have been registered by someone who does not own the mailbox. When
 * the provider proves the mailbox and links to that row, the shared cleanup
 * (`scrubUnverifiedAccount`, also used by the password-reset path) runs in ONE transaction that
 * holds the users row lock: new password, sessions, pending invitations, reversible suspension of
 * API keys, webhooks and report subscriptions, and memberships listed for review. MFA
 * enrolment is removed and memberships are kept. Callers must not hold a transaction around this: it opens its own.
 */
import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "../db";
import { refreshSessions, users } from "../../shared/schema";
import { linkAuthIdentity, type OAuthIdentityProfile } from "./oauth.service";
import { afterUnverifiedScrub } from "./unverified-account-recovery";
import {
  NOTHING_SCRUBBED,
  scrubUnverifiedAccount,
  type UnverifiedScrubResult,
} from "./unverified-account-scrub";
import { disconnectUserSockets } from "./socket-revocation";

export interface UnverifiedResetResult extends UnverifiedScrubResult {
  reset: boolean;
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
    // Verified in the meantime: nothing to scrub, link as for any verified account.
    if (locked && !locked.emailVerified) {
      const scrub = await scrubUnverifiedAccount(tx, userId, unusablePasswordHash);
      await linkAuthIdentity(userId, profile, tx);
      return { reset: true, ...scrub };
    }
    await linkAuthIdentity(userId, profile, tx);
    return { reset: false, ...NOTHING_SCRUBBED };
  });
  // The link has committed: an audit failure must not fail the OAuth callback.
  if (result.reset) await afterUnverifiedScrub(userId, result, "oauth_link_unverified_reset");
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
