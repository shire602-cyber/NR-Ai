/**
 * Authority of queued deliveries (B1).
 *
 * An email waiting in the outbox was authorised when it was queued, not when it is sent. A
 * report delivery a person queued by hand is therefore re-checked at send time: if that person
 * has since lost access to the company (the client owner revoked the practice, the link
 * expired, the member was removed) the message is cancelled and its body dropped. Scheduled
 * runs (no queuing user) are the company own settings and are not affected here; subscriptions
 * configured by a practice user are switched off when that user loses access
 * (see stopDeliveriesOfRevokedUsers in scope.ts).
 */
import { eq } from "drizzle-orm";
import { db } from "../../db";
import { companies, companyReportDeliveryRuns, users } from "../../../shared/schema";
import { scopedCompanyPermissionFailure } from "../../middleware/companyRolePolicy";
import { recipientMayReceiveReports } from "../report-render/recipient-access";

export interface QueuedDeliveryRef {
  category: string;
  companyId: string | null;
  relatedEntityType: string | null;
  relatedEntityId: string | null;
  /** The address this message goes to; re-checked against the company's current access. */
  toAddress?: string | null;
}

/** True when the message may still be sent. Unknown shapes are left to their own guards. */
export async function isQueuedDeliveryAuthorized(row: QueuedDeliveryRef): Promise<boolean> {
  if (row.category !== "report_delivery" || row.relatedEntityType !== "report_delivery_run") {
    return true;
  }
  if (!row.companyId || !row.relatedEntityId) return true;
  // An archived company sends nothing.
  const [company] = await db
    .select({ deletedAt: companies.deletedAt })
    .from(companies)
    .where(eq(companies.id, row.companyId));
  if (!company || company.deletedAt) return false;
  // The recipient may have lost access since the message was queued (retries included).
  if (row.toAddress && !(await recipientMayReceiveReports(row.companyId, row.toAddress))) {
    return false;
  }
  const [run] = await db
    .select({ queuedBy: companyReportDeliveryRuns.queuedBy })
    .from(companyReportDeliveryRuns)
    .where(eq(companyReportDeliveryRuns.id, row.relatedEntityId));
  if (!run?.queuedBy) return true;
  const [actor] = await db
    .select({
      id: users.id,
      isAdmin: users.isAdmin,
      userType: users.userType,
      firmRole: users.firmRole,
    })
    .from(users)
    .where(eq(users.id, run.queuedBy));
  if (!actor) return false;
  const failure = await scopedCompanyPermissionFailure(actor, row.companyId, "reports.read");
  return failure === null;
}
