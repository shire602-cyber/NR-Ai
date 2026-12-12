/**
 * #478: registered VAT tax-group evidence for the e-invoice reporting obligation.
 *
 * Ministerial Decision 197/2026 Art 2 (replacing Art 4(1)(f) and (3) of MD 243/2025) excludes a
 * supply between members of the same registered VAT group from the e-invoicing system for 24
 * months from 1 January 2027, and allows voluntary e-invoicing of an excluded supply. Here the
 * exclusion removes only the REPORTING obligation (`reportingRequired`); delivery is unchanged,
 * so the invoice can still be issued and sent voluntarily.
 *
 * Evidence is effective-dated rows in `einvoice_tax_group_memberships`: the seller company (no
 * contact) and the buyer contact must each hold a row for the same group TRN that covers the
 * transaction day. The day is the invoice ISSUE date (owner decision; the supply date plays no part).
 * An invoice with no issue date yet (draft, preflight) uses the day it would be issued: today in Asia/Dubai. Fail closed: no rows, an outside-the-window day, a different group, or evidence
 * without a valid group TRN and an evidence reference leave reporting mandatory.
 */
import { and, asc, eq, isNull } from "drizzle-orm";
import { db, type AppDatabase } from "../../db";
import {
  einvoiceTaxGroupMemberships,
  type EInvoiceTaxGroupMembership,
} from "../../../shared/schema";
import { isValidUaeTrn, normaliseTrnDigits } from "../../../shared/uae-trn";
import { calendarDateKey, uaeToday } from "../../../shared/uae-date";

/** First transaction day excluded (MD 197/2026: 24 months from 1 January 2027). */
export const INTRA_GROUP_EXCLUSION_FROM = "2027-01-01";
/** Last transaction day excluded: 24 months from 1 Jan 2027 ends on 31 Dec 2028 (inclusive). */
export const INTRA_GROUP_EXCLUSION_TO = "2028-12-31";

export interface IntraGroupEvidence {
  sameGroup: boolean;
  verified: boolean;
  groupTrn: string | null;
}

type MembershipRow = Pick<
  EInvoiceTaxGroupMembership,
  "contactId" | "groupTrn" | "effectiveFrom" | "effectiveTo" | "evidenceRef"
>;

const isoDay = /^\d{4}-\d{2}-\d{2}$/;

export function inIntraGroupExclusionWindow(day: string): boolean {
  return isoDay.test(day) && day >= INTRA_GROUP_EXCLUSION_FROM && day <= INTRA_GROUP_EXCLUSION_TO;
}

function covers(row: MembershipRow, day: string): boolean {
  return row.effectiveFrom <= day && (!row.effectiveTo || day <= row.effectiveTo);
}

function usable(row: MembershipRow): boolean {
  return isValidUaeTrn(row.groupTrn) && row.evidenceRef.trim().length > 0;
}

/**
 * Pure decision. `rows` are one company's memberships. Returns null when there is no evidence for
 * both parties in the same group on that day (reporting stays as it would be).
 */
export function intraGroupEvidence(
  rows: readonly MembershipRow[],
  buyerContactId: string | null | undefined,
  day: string
): IntraGroupEvidence | null {
  if (!buyerContactId || !inIntraGroupExclusionWindow(day)) return null;
  const seller = rows.filter((r) => r.contactId === null && usable(r) && covers(r, day));
  const buyerTrns = new Set(
    rows
      .filter((r) => r.contactId === buyerContactId && usable(r) && covers(r, day))
      .map((r) => normaliseTrnDigits(r.groupTrn))
  );
  const match = seller.find((r) => buyerTrns.has(normaliseTrnDigits(r.groupTrn)));
  return match
    ? { sameGroup: true, verified: true, groupTrn: normaliseTrnDigits(match.groupTrn) }
    : null;
}

type DatedInvoice = {
  date?: Date | string | null;
  einvoiceBuyerContactId?: string | null;
  contactId?: string | null;
};

export type IntraGroupResolver = (
  invoice: DatedInvoice | null | undefined,
  issueDate?: Date | string | null
) => IntraGroupEvidence | null;

/** Load a company's evidence once and answer per invoice (the evidence table is small). */
export async function loadIntraGroupResolver(
  companyId: string,
  conn: Pick<AppDatabase, "select"> = db
): Promise<IntraGroupResolver> {
  const rows = await conn
    .select()
    .from(einvoiceTaxGroupMemberships)
    .where(eq(einvoiceTaxGroupMemberships.companyId, companyId));
  return resolverFor(rows);
}

export function resolverFor(rows: readonly MembershipRow[]): IntraGroupResolver {
  if (rows.length === 0) return () => null;
  return (invoice, issueDate) => {
    if (!invoice) return null;
    const day = calendarDateKey(issueDate ?? invoice.date) || uaeToday();
    return intraGroupEvidence(rows, invoice.einvoiceBuyerContactId ?? invoice.contactId, day);
  };
}

export async function listTaxGroupMemberships(companyId: string, conn: AppDatabase = db) {
  return conn
    .select()
    .from(einvoiceTaxGroupMemberships)
    .where(eq(einvoiceTaxGroupMemberships.companyId, companyId))
    .orderBy(asc(einvoiceTaxGroupMemberships.effectiveFrom));
}

export async function createTaxGroupMembership(
  companyId: string,
  input: {
    contactId: string | null;
    groupTrn: string;
    effectiveFrom: string;
    effectiveTo: string | null;
    evidenceRef: string;
  },
  userId: string,
  conn: AppDatabase = db
) {
  const [row] = await conn
    .insert(einvoiceTaxGroupMemberships)
    .values({
      companyId,
      contactId: input.contactId,
      groupTrn: normaliseTrnDigits(input.groupTrn),
      effectiveFrom: input.effectiveFrom,
      effectiveTo: input.effectiveTo,
      evidenceRef: input.evidenceRef.trim(),
      createdBy: userId,
    })
    .returning();
  return row;
}

/** End an open membership on `effectiveTo` (never deletes the evidence). Undefined when not found. */
export async function endTaxGroupMembership(
  companyId: string,
  id: string,
  effectiveTo: string,
  userId: string,
  conn: AppDatabase = db
) {
  const [before] = await conn
    .select()
    .from(einvoiceTaxGroupMemberships)
    .where(
      and(
        eq(einvoiceTaxGroupMemberships.companyId, companyId),
        eq(einvoiceTaxGroupMemberships.id, id),
        isNull(einvoiceTaxGroupMemberships.effectiveTo)
      )
    );
  if (!before) return undefined;
  const [after] = await conn
    .update(einvoiceTaxGroupMemberships)
    .set({ effectiveTo, endedBy: userId })
    .where(eq(einvoiceTaxGroupMemberships.id, id))
    .returning();
  return { before, after };
}
