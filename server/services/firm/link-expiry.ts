/**
 * Expired practice links (B1). A link past its end date already grants nothing (every role lookup
 * applies the window); this sweep then treats it exactly like a revoke so nothing lingers:
 * the link is closed, running timers settled, memberships and assignments the practice created
 * are removed, report subscriptions it configured are switched off and pending staff approvals
 * are cancelled. Direct owner and accountant memberships are untouched.
 */
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { db } from "../../db";
import { createLogger } from "../../config/logger";
import { firmClientLinks, firms } from "../../../shared/schema";
import { listJobs, registerJob } from "../../platform/job-registry";
import { recordAudit } from "../audit.service";
import { revokeCompanyAccess } from "./scope";

const log = createLogger("practice-link-expiry");
export const LINK_EXPIRY_JOB = "practice.linkExpirySweep";

export async function sweepExpiredLinks(): Promise<number> {
  const due = await db
    .select({
      id: firmClientLinks.id,
      firmId: firmClientLinks.firmId,
      companyId: firmClientLinks.companyId,
      isNr: firms.isNr,
    })
    .from(firmClientLinks)
    .innerJoin(firms, eq(firms.id, firmClientLinks.firmId))
    .where(
      and(
        eq(firmClientLinks.status, "active"),
        isNotNull(firmClientLinks.endsAt),
        isNotNull(firmClientLinks.companyId),
        sql`${firmClientLinks.endsAt} <= (statement_timestamp() at time zone 'UTC')`
      )
    );
  let ended = 0;
  for (const link of due) {
    if (!link.companyId) {
      log.warn({ linkId: link.id }, "Expired practice link has no company; skipped");
      continue;
    }
    try {
      await revokeCompanyAccess({
        firmId: link.firmId,
        isNr: link.isNr,
        companyId: link.companyId,
        disconnect: {
          linkId: link.id,
          actorId: null,
          reason: "Access window ended",
          authority: "link_expired",
        },
      });
      await recordAudit({
        userId: null,
        companyId: link.companyId,
        action: "firm_link_expired",
        entityType: "firm_client_link",
        entityId: link.id,
        extra: { firmId: link.firmId },
      });
      ended++;
    } catch (err) {
      log.error({ err, linkId: link.id }, "Could not end an expired practice link");
    }
  }
  return ended;
}

/** Register the sweep (every 15 minutes). Idempotent. */
export function registerLinkExpiryJob(): void {
  if (listJobs().some((j) => j.name === LINK_EXPIRY_JOB)) return;
  registerJob({
    name: LINK_EXPIRY_JOB,
    cron: "*/15 * * * *",
    description: "End practice links whose end date has passed, like a client revoke",
    run: async () => {
      const ended = await sweepExpiredLinks();
      if (ended) log.info({ ended }, "Expired practice links ended");
    },
  });
}
