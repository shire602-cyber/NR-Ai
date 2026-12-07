import { and, eq, inArray, ne } from "drizzle-orm";
import { db } from "../../db";
import { firmClientLinks } from "../../../shared/schema";
import { NR_FIRM_ID } from "./scope";
import { withNrClientVatGroup, type NrClientVatGroup } from "../firm-clients.service";

/**
 * Of these companies, the ids another firm (not NR) actively manages. The hard-coded NR
 * client VAT-group table is keyed on company names and is NR's own; a client that another firm
 * manages must not inherit it (T-664). A company with no active link is treated as NR's own
 * (NR's legacy clients are not all linked), so NR's deadlines are unchanged.
 */
export async function companyIdsManagedByOtherFirm(
  companyIds: readonly string[]
): Promise<Set<string>> {
  if (companyIds.length === 0) return new Set();
  const rows = await db
    .select({ companyId: firmClientLinks.companyId })
    .from(firmClientLinks)
    .where(
      and(
        inArray(firmClientLinks.companyId, [...companyIds]),
        eq(firmClientLinks.status, "active"),
        ne(firmClientLinks.firmId, NR_FIRM_ID)
      )
    );
  return new Set(rows.map((r) => r.companyId).filter((id): id is string => id != null));
}

/** Each row with `managedByOtherFirm` set from one batched lookup (never one query per row). */
export async function tagManagedByOtherFirm<T extends { id: string }>(
  rows: readonly T[]
): Promise<(T & { managedByOtherFirm: boolean })[]> {
  const other = await companyIdsManagedByOtherFirm(rows.map((r) => r.id));
  return rows.map((r) => ({ ...r, managedByOtherFirm: other.has(r.id) }));
}

/** One company: its NR VAT-group tag, unless another firm manages it (T-664). */
export async function withNrVatGroupForCompany<
  T extends {
    id: string;
    name: string;
    companyType?: string | null;
    vatPeriodStartMonth?: number | null;
  },
>(company: T): Promise<T & { nrVatGroup?: NrClientVatGroup }> {
  const other = await companyIdsManagedByOtherFirm([company.id]);
  return withNrClientVatGroup(company, other.has(company.id));
}
