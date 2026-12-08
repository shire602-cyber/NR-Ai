import { and, inArray } from "drizzle-orm";
import { db } from "../../db";
import { companies } from "../../../shared/schema";
import { nrTableEligibleSql } from "./nr-table-eligibility";
import { withNrClientVatGroup, type NrClientVatGroup } from "../firm-clients.service";

/** Of these companies, the ids the NR name table may apply to (one batched query). */
export async function companyIdsEligibleForNrTable(
  companyIds: readonly string[]
): Promise<Set<string>> {
  if (companyIds.length === 0) return new Set();
  const rows = await db
    .select({ id: companies.id })
    .from(companies)
    .where(and(inArray(companies.id, [...companyIds]), nrTableEligibleSql("companies.id")));
  return new Set(rows.map((r) => r.id));
}

/** Each row with `nrTableEligible` set from one batched lookup (never one query per row). */
export async function tagNrTableEligibility<T extends { id: string }>(
  rows: readonly T[]
): Promise<(T & { nrTableEligible: boolean })[]> {
  const eligible = await companyIdsEligibleForNrTable(rows.map((r) => r.id));
  return rows.map((r) => ({ ...r, nrTableEligible: eligible.has(r.id) }));
}

/** One company: its NR VAT-group tag, only when the NR table may apply to it. */
export async function withNrVatGroupForCompany<
  T extends {
    id: string;
    name: string;
    companyType?: string | null;
    vatPeriodStartMonth?: number | null;
  },
>(company: T): Promise<T & { nrVatGroup?: NrClientVatGroup }> {
  const eligible = await companyIdsEligibleForNrTable([company.id]);
  return withNrClientVatGroup(company, eligible.has(company.id));
}
