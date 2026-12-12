/**
 * T-1068: what runs after the account-recovery cleanup has committed: drop live sockets, write the
 * per-company audit rows and email the owner that integrations were paused. Kept apart from
 * unverified-account-scrub.ts (pure SQL, imported by storage) so storage never imports the audit,
 * email or socket services.
 */
import { eq } from "drizzle-orm";
import { db } from "../db";
import { users } from "../../shared/schema";
import { getEnv } from "../config/env";
import { createLogger } from "../config/logger";
import { recordAudit } from "./audit.service";
import { buildAccountRecoveryNoticeEmail, sendEmail } from "./email.service";
import { disconnectUserSockets } from "./socket-revocation";
import type { UnverifiedScrubResult } from "./unverified-account-scrub";

const log = createLogger("unverified-recovery");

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
