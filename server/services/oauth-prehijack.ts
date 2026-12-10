/**
 * T-572: OAuth linking onto an unverified account.
 *
 * An unverified user row may have been registered by someone who does not own the mailbox. When
 * the provider proves the mailbox and links to that row, everything the registrant could have
 * planted on it is removed in ONE transaction that holds the users row lock: the password,
 * sessions, MFA enrolment and recovery codes, API keys and webhooks the user created, pending
 * invitations the user sent and memberships granted through them (`scrubUnverifiedAccount`, shared
 * with the password-reset path). The user's own memberships are kept (the row may be the genuine
 * owner who never clicked verify). Callers must not hold a transaction around this: it opens its own.
 */
import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "../db";
import { refreshSessions, users } from "../../shared/schema";
import { linkAuthIdentity, type OAuthIdentityProfile } from "./oauth.service";
import { scrubUnverifiedAccount, type UnverifiedScrubResult } from "./unverified-account-scrub";
import { recordAudit } from "./audit.service";
import { disconnectUserSockets } from "./socket-revocation";
import { createLogger } from "../config/logger";

const log = createLogger("oauth-prehijack");

export interface UnverifiedResetResult extends UnverifiedScrubResult {
  reset: boolean;
}

const NOTHING_SCRUBBED: UnverifiedScrubResult = {
  apiKeysRevoked: 0,
  invitationsRevoked: 0,
  webhooksDisabled: 0,
  membershipsRemoved: 0,
  revokedKeys: [],
};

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
