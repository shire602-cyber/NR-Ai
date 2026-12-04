/**
 * The one client population behind every firm MRR figure (T-442).
 *
 * MRR is revenue the firm bills through engagements, so the population is: the firm's OWN active
 * engagements (engagements.firm_id = the firm) on non-deleted companies, of ANY company type. A
 * linked customer-type organisation that accepted a fee letter is billed like any client, so it
 * counts. Another firm's engagement on a shared company never does.
 *
 * /api/firm/analytics/revenue totalMRR and the value-ops projectedNraMonthlyRevenue both read
 * these rows, so the two cannot drift. `companyIds` is the caller's accessible set (null = no
 * company restriction beyond the firm filter).
 */
import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "../../db";
import { companies, engagements } from "../../../shared/schema";

export interface FirmMrrEngagementRow {
  companyId: string;
  fee: number | null;
  billingCycle: string | null;
}

export async function loadFirmMrrEngagements(
  firmId: string,
  companyIds: string[] | null
): Promise<FirmMrrEngagementRow[]> {
  if (companyIds !== null && companyIds.length === 0) return [];
  const conditions = [
    eq(engagements.firmId, firmId),
    eq(engagements.status, "active"),
    isNull(companies.deletedAt),
  ];
  if (companyIds !== null) conditions.push(inArray(engagements.companyId, companyIds));
  return (await db
    .select({
      companyId: engagements.companyId,
      fee: engagements.monthlyFee,
      billingCycle: engagements.billingCycle,
    })
    .from(engagements)
    .innerJoin(companies, eq(companies.id, engagements.companyId))
    .where(and(...conditions))) as FirmMrrEngagementRow[];
}
