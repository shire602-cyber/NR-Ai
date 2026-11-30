/**
 * A1 (C1): a submitted or filed VAT return closes its period for VAT-affecting postings.
 *
 * The VAT 201 is computed from the documents and journals dated in the period, so a document
 * back-dated into a filed period would silently change a return that has already been declared
 * (FDL 8/2017 Art. 78 records must agree with the return). The kernel therefore refuses, with
 * 409 VAT_PERIOD_FILED, to post, reverse or void an entry that affects VAT when the entry (or,
 * for a reversal, the entry it undoes) is dated inside such a period. The refusal names the
 * correct path (Executive Regulation Art. 70):
 *   - date the document in the current open period: a net error up to AED 10,000 is corrected
 *     in the return for the period in which it is found;
 *   - above AED 10,000, open a voluntary disclosure first (POST /api/vat-returns/:id/amend).
 *     The amendment draft re-opens the period for corrections. The filed return remains
 *     effective until the amended return is submitted.
 *
 * "Affects VAT": a line on a VAT control account (1050 / 2020 or any account flagged
 * is_vat_account), a tax-document source the VAT engine reads (zero-rated and exempt invoices
 * post no VAT line but land in Box 4 / Box 5), or (B1: NH1) an entry the VAT engine reports from
 * its own record whatever its lines: a bank-line entry with a VAT treatment and a fixed-asset
 * disposal for consideration (`reportsVat` when posted; their match / register row when one of
 * them is reversed). An exempt bank-line receipt dated in a filed quarter would otherwise move
 * Box 5, and with partial exemption the recovery ratio, after the return was declared.
 *
 * Settlements of a filed return (B1: NL1) are not part of any period's boxes (the engine skips
 * them), so they and their reversals are never refused although they touch 2020 / 1050.
 */
import { sql } from "drizzle-orm";
import type { JournalLineVatTreatment } from "../../shared/journal-line-treatments";
import { uaeToday } from "../../shared/uae-date";
import { DomainError } from "../errors";
import { ENTRY_LOCAL_DATE_SQL } from "../reporting/ledger-query";
import {
  depositApplicationTaxDateSql,
  depositApplicationVatDateSql,
  salesTaxPointSql,
} from "../tax/sales-tax-point";
import { effectiveVatFilingStatus } from "../tax/vat-filing-filter";
import { ledgerQueryable, rowsOf } from "./tx";
import type { LedgerTx } from "./types";
import {
  getFilingVatGroup,
  resolveFilingVatGroup,
  UNVERIFIED_VAT_GROUP,
  vatGroupVerificationRequiredError,
  type VerifiedVatGroup,
} from "./vat-group-scope";

/** Journal sources whose documents the VAT engine reports, whatever their lines. */
export const VAT_DOCUMENT_SOURCES: ReadonlySet<string> = new Set([
  "invoice",
  "bill",
  "bill_reversal",
  "vendor_debit_note",
  "receipt",
  "vat_bad_debt_relief",
  "vat_partial_exemption",
  "customer_deposit",
]);

/**
 * Sources whose reversal the VAT engine reports on the reversal's own date, not by un-reporting
 * the original: a bad-debt relief recovered after payment (Art. 64(3)) is an output adjustment in
 * the period the payment is received. Reversing one whose claim sits in a filed period leaves that
 * return unchanged, so only the reversal's own date is checked.
 */
export const REVERSAL_REPORTED_ON_OWN_DATE: ReadonlySet<string> = new Set(["vat_bad_debt_relief"]);

/**
 * NL1 (B1 + B2): sources that touch the VAT control accounts but are not VAT transactions of any
 * period: the payment / refund of a return (and its reversal) clears 2020 / 1050 and changes no
 * box (the VAT engine leaves it out), so no filed period is affected by it.
 */
export const VAT_LOCK_EXEMPT_SOURCES: ReadonlySet<string> = new Set(["vat_return_settlement"]);

const VAT201_JOURNAL_TREATMENTS: readonly JournalLineVatTreatment[] = [
  "standard",
  "zero_rated",
  "exempt",
];

export function isVat201JournalTreatment(
  treatment: JournalLineVatTreatment | null | undefined
): boolean {
  return treatment != null && VAT201_JOURNAL_TREATMENTS.includes(treatment);
}

/**
 * B1 (NH1): an entry the VAT engine reports from its own record (bank-line VAT treatment, a
 * fixed-asset disposal for consideration, or treated manual journal), checked when the entry
 * is posted from a draft, reversed or voided.
 */
async function reportedByVatEngine(
  tx: LedgerTx,
  companyId: string,
  entryId: string
): Promise<boolean> {
  const res = await tx.execute(sql`
    SELECT 1 FROM bank_transaction_matches
     WHERE company_id = ${companyId} AND journal_entry_id = ${entryId}
       AND vat_treatment IS NOT NULL
    UNION ALL
    SELECT 1 FROM fixed_assets
     WHERE company_id = ${companyId} AND disposal_entry_id = ${entryId}
       AND disposal_invoice_id IS NULL
       AND disposal_vat_treatment IS NOT NULL AND disposal_vat_treatment <> 'out_of_scope'
       AND COALESCE(disposal_amount, 0) <> 0
    UNION ALL
    SELECT 1 FROM journal_lines jl
     JOIN journal_entries je ON je.id = jl.entry_id
     WHERE je.company_id = ${companyId} AND je.id = ${entryId}
       AND jl.vat_treatment IN (${sql.join(
         VAT201_JOURNAL_TREATMENTS.map((treatment) => sql`${treatment}`),
         sql`, `
       )})
    LIMIT 1
  `);
  return rowsOf(res).length > 0;
}

/** Return statuses that close the period (an "amended" return is superseded by its draft). */
export const VAT_LOCKING_STATUSES = ["submitted", "filed"] as const;

/** Voluntary disclosure threshold (Exec. Reg. Art. 70): net tax difference in AED. */
export const VOLUNTARY_DISCLOSURE_THRESHOLD_AED = 10_000;

export interface FiledVatPeriod {
  vatReturnId: string;
  status: string;
  periodStart: string;
  periodEnd: string;
}

type VatPeriodClosure = FiledVatPeriod | typeof UNVERIFIED_VAT_GROUP;

function nextDay(iso: string): string {
  const d = new Date(`${iso}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/**
 * Return mutations take the exclusive lock for the company. Journal writes take the shared
 * lock, so checking for a filed period and posting cannot straddle a filing commit.
 * One company lock also covers settlements on the same amendment chain.
 */
export async function lockVatReturns(
  tx: LedgerTx,
  companyId: string,
  mode: "shared" | "exclusive" = "exclusive"
): Promise<void> {
  const key = sql`hashtextextended('vat-returns:' || ${companyId}::uuid::text, 0)`;
  await tx.execute(
    mode === "shared"
      ? sql`SELECT pg_advisory_xact_lock_shared(${key})`
      : sql`SELECT pg_advisory_xact_lock(${key})`
  );
}

/** Lock the companies in the same order for group filing and group membership edits. */
export async function lockVatReturnCompanies(tx: LedgerTx, companyIds: string[]): Promise<void> {
  for (const id of [...new Set(companyIds.map((id) => id.toLowerCase()))].sort()) {
    await lockVatReturns(tx, id);
  }
}

/** Serialize a representative's filing scope selection and membership changes before locking companies. */
export async function lockVatGroupMembership(
  tx: LedgerTx,
  representativeId: string
): Promise<void> {
  const key = sql`hashtextextended('vat-group-membership:' || ${representativeId}::uuid::text, 0)`;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${key})`);
}

async function hasOpenAmendment(
  tx: LedgerTx,
  returnId: string,
  group: VerifiedVatGroup | null
): Promise<boolean> {
  const res = await tx.execute(sql`
    SELECT a.vat_group_id AS "vatGroupId", a.reconciliation_snapshot -> 'filingVatGroup' AS scope
      FROM vat_returns r
      JOIN vat_returns a ON a.amends_return_id = r.id AND a.company_id = r.company_id
       AND a.period_start::date = r.period_start::date AND a.period_end::date = r.period_end::date
     WHERE r.id = ${returnId} AND a.status IN ('draft', 'pending_review', 'ready')
  `);
  return rowsOf<{ vatGroupId: string | null; scope: unknown }>(res).some((amendment) => {
    if (!group) return amendment.vatGroupId === null && amendment.scope === null;
    const scope = getFilingVatGroup({ filingVatGroup: amendment.scope });
    return (
      amendment.vatGroupId === group.groupId &&
      scope?.groupId === group.groupId &&
      scope.memberAuthority === group.memberAuthority &&
      scope.memberIds.length === group.memberIds.length &&
      scope.memberIds.every((id, index) => id === group.memberIds[index])
    );
  });
}

interface ClosureCandidate {
  id: string;
  status: string;
  companyId: string;
  amendsReturnId: string | null;
  vatGroupId: string | null;
  authorizedMember: boolean;
  reconciliationSnapshot: unknown;
  ps: string;
  pe: string;
}

/**
 * Every submitted / filed return (own, or a group representative's) that overlaps [from, to] and
 * could cover the company, newest period end first. Shared by the posting lock and the read-only
 * attribution list so both read the same evidence.
 */
async function loadClosureCandidates(
  tx: LedgerTx,
  companyId: string,
  from: string,
  to: string,
  excludeReturnIds?: string[]
): Promise<ClosureCandidate[]> {
  const memberId = companyId.toLowerCase();
  // The filer is the return's own company: a group's past returns stay attributed to the
  // representative that filed them even if the group row later names another representative.
  const withFiler = sql`jsonb_build_array(${memberId}::text, h.company_id::text)`;
  const auditMembers = sql`jsonb_build_array(${memberId}::text, a.company_id::text)`;
  const excludeReturns = excludeReturnIds?.length
    ? sql`AND vat_returns.id NOT IN (${sql.join(
        excludeReturnIds.map((id) => sql`${id}::uuid`),
        sql`, `
      )})`
    : sql.empty();
  // Find evidence linking this company to a group before resolving any of its filings.
  // Dated snapshot evidence includes amended ancestors, which keep the original period.
  const res = await tx.execute(sql`
    WITH own_return AS (
      SELECT vat_returns.*, ${effectiveVatFilingStatus} AS effective_status FROM vat_returns
       WHERE company_id = ${companyId}
         ${excludeReturns}
         AND status IN ('submitted', 'filed', 'amended')
         AND ${effectiveVatFilingStatus} IN ('submitted', 'filed')
         AND period_end >= ${from}::date
         AND period_start < ${to}::date + interval '1 day'
    ),
    linked_audits AS MATERIALIZED (
      SELECT a.company_id, a.resource_id,
             min(a.created_at) FILTER (WHERE CASE WHEN pg_input_is_valid(a.details, 'jsonb')
                          THEN (a.details::jsonb #>> '{after,memberAuthority}') = 'settings.company'
                            AND lower((a.details::jsonb #> '{after,members}')::text)::jsonb @> ${auditMembers}
                          ELSE false END) AS authorized_since
        FROM audit_logs a
       WHERE a.resource_type = 'vat_group'
         AND a.action = 'vat.group.upsert'
         -- Match the release GIN expression and verify exact JSON membership below.
         AND CASE WHEN octet_length(a.details) <= 2048
                  THEN string_to_array(lower(a.details), '"')
                  ELSE regexp_split_to_array(lower(a.details), '"|[^"]{37,}')
             END @> ARRAY[${memberId}::text]
         AND CASE WHEN pg_input_is_valid(a.details, 'jsonb')
                  THEN lower((a.details::jsonb #> '{before,members}')::text)::jsonb @> ${auditMembers}
                    OR lower((a.details::jsonb #> '{after,members}')::text)::jsonb @> ${auditMembers}
                  ELSE false END
       GROUP BY a.company_id, a.resource_id
    ),
    linked_groups AS MATERIALIZED (
      -- The company's own group is kept too: after a representative change the company may be the
      -- current representative while the returns were filed by the previous one. Its own returns
      -- are excluded in the lateral read below, so an ordinary representative gains no candidates.
      SELECT g.id, g.representative_company_id
        FROM vat_groups g
       WHERE (
           EXISTS (
             SELECT 1 FROM vat_group_members m
              WHERE m.company_id = ${companyId} AND m.group_id = g.id
           )
           OR EXISTS (
             SELECT 1 FROM vat_returns h
              WHERE (h.company_id = g.representative_company_id OR h.vat_group_id = g.id)
                AND h.company_id <> ${companyId}
                AND h.status IN ('submitted', 'filed', 'amended')
                AND h.period_end >= ${from}::date
                AND h.period_start < ${to}::date + interval '1 day'
                AND lower(h.reconciliation_snapshot #>> '{filingVatGroup,groupId}') = g.id::text
                AND lower((h.reconciliation_snapshot #> '{filingVatGroup,memberIds}')::text)::jsonb
                    @> ${withFiler}
           )
           OR EXISTS (SELECT 1 FROM linked_audits a WHERE a.resource_id = g.id::text)
         )
    )
    SELECT id, status, company_id AS "companyId", amends_return_id AS "amendsReturnId",
           vat_group_id AS "vatGroupId",
           authorized_member AS "authorizedMember",
           jsonb_build_object('filingVatGroup', reconciliation_snapshot -> 'filingVatGroup') AS "reconciliationSnapshot",
           period_start::date::text AS ps, period_end::date::text AS pe
      FROM (
        SELECT id, effective_status AS status, company_id, amends_return_id, vat_group_id, reconciliation_snapshot,
               period_start, period_end, false AS authorized_member
          FROM own_return
        UNION ALL
        SELECT r.id, r.effective_status, r.company_id, r.amends_return_id, r.vat_group_id,
               r.reconciliation_snapshot, r.period_start, r.period_end,
               -- The authorising audit belongs to the filer (the return's company), not to
               -- whoever represents the group today.
               COALESCE((
                 SELECT a.authorized_since FROM linked_audits a
                  WHERE a.resource_id = g.id::text AND a.company_id = r.company_id
               ) <= r.created_at, false)
          FROM linked_groups g
          CROSS JOIN LATERAL (
            SELECT vat_returns.*, ${effectiveVatFilingStatus} AS effective_status FROM vat_returns
             WHERE company_id <> ${companyId}
               ${excludeReturns}
               AND (
                 vat_group_id = g.id
                 -- Known residue: an amendment draft with no vat_group_id is still found only
                 -- through the group's current representative.
                 OR (company_id = g.representative_company_id
                     AND vat_group_id IS NULL AND amends_return_id IS NOT NULL)
               )
               AND status IN ('submitted', 'filed', 'amended')
               AND ${effectiveVatFilingStatus} IN ('submitted', 'filed')
               AND period_end >= ${from}::date
               AND period_start < ${to}::date + interval '1 day'
             OFFSET 0
          ) r
      ) candidate
     ORDER BY period_end DESC
  `);
  return rowsOf<ClosureCandidate>(res);
}

/** Find a VAT posting lock, or an overlapping effective return when checking filing scope. */
export async function findFiledVatPeriod(
  tx: LedgerTx,
  companyId: string,
  from: string,
  to = from,
  options: { excludeReturnIds?: string[]; includePeriodsUnderAmendment?: boolean } = {}
): Promise<VatPeriodClosure | null> {
  const memberId = companyId.toLowerCase();
  const candidates = await loadClosureCandidates(tx, companyId, from, to, options.excludeReturnIds);
  let unresolved = false;
  for (const r of candidates) {
    const ownReturn = r.companyId === memberId;
    const group = await resolveFilingVatGroup(tx, r, null);
    if (group === UNVERIFIED_VAT_GROUP) {
      unresolved ||= ownReturn || r.authorizedMember;
      continue;
    }
    if (
      ownReturn ||
      (group?.memberAuthority === "settings.company" && group.memberIds.includes(memberId))
    ) {
      if (!options.includePeriodsUnderAmendment && (await hasOpenAmendment(tx, r.id, group))) {
        continue;
      }
      return {
        vatReturnId: r.id,
        status: r.status,
        periodStart: r.ps,
        periodEnd: r.pe,
      };
    }
  }
  // These candidates already have a membership link. An unresolved candidate requires
  // verification, while a verified snapshot decides membership by itself.
  return unresolved ? UNVERIFIED_VAT_GROUP : null;
}

export interface ListedVatClosure extends FiledVatPeriod {
  /** An amendment draft is open: the return stays effective but its period is re-opened. */
  underAmendment: boolean;
  /** True for the company's own return, false for a VAT group representative's return. */
  ownReturn: boolean;
  /** The company that owns the return (lower case): the member itself or the representative. */
  companyId: string;
}

/**
 * Read-only batch of the closed returns that cover the company anywhere in [from, to], decided by
 * the same candidate evidence and group-scope rules as `findFiledVatPeriod` (membership as at the
 * return's filing, never today's members), but without stopping at the first hit and without
 * skipping a return whose amendment is open (that is reported as `underAmendment`). One candidate
 * read plus the per-return scope checks, so the cost follows the number of returns, not dates.
 * `unresolvedPeriods` are overlapping returns whose group membership could not be verified.
 */
export async function listVatClosures(
  tx: LedgerTx,
  companyId: string,
  from: string,
  to = from
): Promise<{
  closures: ListedVatClosure[];
  unresolvedPeriods: { periodStart: string; periodEnd: string }[];
}> {
  const memberId = companyId.toLowerCase();
  const candidates = await loadClosureCandidates(tx, companyId, from, to);
  const closures: ListedVatClosure[] = [];
  const unresolvedPeriods: { periodStart: string; periodEnd: string }[] = [];
  for (const r of candidates) {
    const ownReturn = r.companyId === memberId;
    const group = await resolveFilingVatGroup(tx, r, null);
    if (group === UNVERIFIED_VAT_GROUP) {
      if (ownReturn || r.authorizedMember) {
        unresolvedPeriods.push({ periodStart: r.ps, periodEnd: r.pe });
      }
      continue;
    }
    if (
      ownReturn ||
      (group?.memberAuthority === "settings.company" && group.memberIds.includes(memberId))
    ) {
      closures.push({
        vatReturnId: r.id,
        status: r.status,
        periodStart: r.ps,
        periodEnd: r.pe,
        underAmendment: await hasOpenAmendment(tx, r.id, group),
        ownReturn,
        companyId: r.companyId,
      });
    }
  }
  return { closures, unresolvedPeriods };
}

async function touchesVatAccount(
  tx: LedgerTx,
  companyId: string,
  accountIds: string[]
): Promise<boolean> {
  const ids = [...new Set(accountIds)].filter(Boolean);
  if (ids.length === 0) return false;
  const res = await tx.execute(sql`
    SELECT 1 FROM accounts
     WHERE company_id = ${companyId}
       AND id IN (${sql.join(
         ids.map((id) => sql`${id}::uuid`),
         sql`, `
       )})
       AND ((is_vat_account = true AND vat_type IN ('input', 'output')) OR code IN ('1050', '2020'))
     LIMIT 1
  `);
  return rowsOf(res).length > 0;
}

/** The 409 refusal, with the correction paths the user can take. */
export function vatPeriodFiledError(period: VatPeriodClosure, postingDate: string): DomainError {
  if (period === UNVERIFIED_VAT_GROUP) return vatGroupVerificationRequiredError();
  const nextOpen = nextDay(period.periodEnd);
  return new DomainError(
    "VAT_PERIOD_FILED",
    409,
    {
      vatReturnId: period.vatReturnId,
      returnStatus: period.status,
      periodStart: period.periodStart,
      periodEnd: period.periodEnd,
      postingDate,
      nextOpenPeriodStart: nextOpen,
      correctionPaths: [
        {
          kind: "next_return_correction",
          dateOnOrAfter: nextOpen,
          maxNetTaxAed: VOLUNTARY_DISCLOSURE_THRESHOLD_AED,
          basis: "Executive Regulation Art. 70",
        },
        {
          kind: "voluntary_disclosure",
          endpoint: `/api/vat-returns/${period.vatReturnId}/amend`,
          aboveNetTaxAed: VOLUNTARY_DISCLOSURE_THRESHOLD_AED,
          basis: "Executive Regulation Art. 70; FTA Form 211",
        },
      ],
    },
    `The VAT return for ${period.periodStart} to ${period.periodEnd} has been ${period.status}, so this VAT period is closed. ` +
      `Date the document on or after ${nextOpen}: a net tax difference of up to AED 10,000 is corrected in that period's return (Executive Regulation Art. 70). ` +
      `Above AED 10,000, open a voluntary disclosure (amend the filed return) first; the period re-opens until the amended return is submitted.`
  );
}

/**
 * Throw 409 VAT_PERIOD_FILED when a posted entry affecting VAT falls in (or, for a reversal,
 * undoes an entry in) a submitted / filed UAE reporting period. The caller holds the VAT return lock.
 */
export async function assertVatPeriodOpen(
  tx: LedgerTx,
  input: {
    companyId: string;
    date: Date;
    source: string | null;
    sourceId?: string | null;
    accountIds: string[];
    reversedEntryId?: string | null;
    /** The VAT engine reports this entry from its own record (see PostJournalInput). */
    reportsVat?: boolean;
    /** A draft being posted: reported by the engine when its bank match carries a treatment. */
    entryId?: string | null;
  }
): Promise<void> {
  if (VAT_LOCK_EXEMPT_SOURCES.has(input.source ?? "")) return;
  const dates = [uaeToday(input.date)];
  if (input.source === "invoice" && input.sourceId && !input.reversedEntryId) {
    const point = await tx.execute(sql`
      SELECT (${sql.raw(salesTaxPointSql("si"))})::text AS d FROM invoices si
       WHERE si.company_id = ${input.companyId} AND si.id = ${input.sourceId}
    `);
    const date = rowsOf<{ d: string | null }>(point)[0]?.d;
    if (date) dates[0] = date;
  }
  if (input.source === "customer_deposit" && input.sourceId && !input.reversedEntryId) {
    const { rows } = await ledgerQueryable(tx).query(
      `SELECT (${depositApplicationVatDateSql("$1", "$2")})::text AS d`,
      [input.companyId, input.sourceId]
    );
    if (rows[0]?.d) dates[0] = rows[0].d;
  }
  let originalSource: string | null = null;
  if (input.reversedEntryId) {
    const res = await tx.execute(sql`
      SELECT COALESCE(${sql.raw(salesTaxPointSql("si"))}, dep.d, ${sql.raw(ENTRY_LOCAL_DATE_SQL)})::text AS d,
             je.source, dep.d::text AS deposit_application_date
        FROM journal_entries je LEFT JOIN invoices si
          ON je.source = 'invoice' AND si.id = je.source_id AND si.company_id = je.company_id
        LEFT JOIN LATERAL (
          SELECT ${sql.raw(depositApplicationVatDateSql("je.company_id", "je.source_id"))} AS d
        ) dep ON je.source = 'customer_deposit'
       WHERE je.id = ${input.reversedEntryId} AND je.company_id = ${input.companyId}
    `);
    const original = rowsOf<Record<string, string | null>>(res)[0];
    if (VAT_LOCK_EXEMPT_SOURCES.has(original?.source ?? "")) return;
    if (original?.d && !REVERSAL_REPORTED_ON_OWN_DATE.has(original.source ?? "")) {
      originalSource = original.source;
      if (originalSource === "invoice" || original.deposit_application_date) dates[0] = original.d;
      else dates.push(original.d);
    }
  }
  const affectsVat =
    VAT_DOCUMENT_SOURCES.has(input.source ?? "") ||
    VAT_DOCUMENT_SOURCES.has(originalSource ?? "") ||
    input.reportsVat === true ||
    (await touchesVatAccount(tx, input.companyId, input.accountIds)) ||
    (!!input.reversedEntryId &&
      (await reportedByVatEngine(tx, input.companyId, input.reversedEntryId))) ||
    (!!input.entryId && (await reportedByVatEngine(tx, input.companyId, input.entryId)));
  if (!affectsVat) return;
  await lockVatReturns(tx, input.companyId, "shared");
  for (const date of new Set(dates)) {
    const period = await findFiledVatPeriod(tx, input.companyId, date);
    if (period) throw vatPeriodFiledError(period, date);
  }
}

/** Lock both return periods if recording or removing a receipt would move the sale. */
export async function assertInvoicePaymentTaxPointOpen(
  tx: LedgerTx,
  companyId: string,
  invoiceId: string,
  payment: { date: Date; appliedAmount: number } | { id: string }
): Promise<void> {
  const current = salesTaxPointSql("si");
  const removing = "id" in payment;
  const next = removing ? salesTaxPointSql("si", "$3::uuid") : `LEAST(${current}, $3::date)`;
  const { rows } = await ledgerQueryable(tx).query(
    `WITH points AS (
      SELECT (${current}) AS old_date, (${next}) AS new_date
       FROM invoices si
      WHERE si.company_id = $1 AND si.id = $2 ${removing ? "" : "AND $4 >= si.total"}
        AND si.invoice_type NOT IN ('credit_note', 'debit_note')
    ), deposit_points AS (
      SELECT ${depositApplicationTaxDateSql("p.old_date", "d")} AS old_date,
             ${depositApplicationTaxDateSql("p.new_date", "d")} AS new_date
        FROM points p
        JOIN customer_credit_allocations a ON a.invoice_id = $2 AND a.company_id = $1
        JOIN customer_credits c ON c.id = a.credit_id AND c.company_id = a.company_id
        JOIN customer_deposits d ON d.id = c.source_id AND d.company_id = a.company_id
        JOIN journal_entries je ON je.id = a.journal_entry_id AND je.company_id = a.company_id
       WHERE p.old_date <> p.new_date AND a.kind = 'apply' AND c.source_type = 'deposit'
         AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL
    )
    SELECT date::text FROM (
      SELECT old_date AS date FROM points WHERE old_date <> new_date
      UNION SELECT new_date FROM points WHERE old_date <> new_date
      UNION SELECT old_date FROM deposit_points WHERE old_date <> new_date
      UNION SELECT new_date FROM deposit_points WHERE old_date <> new_date
    ) changed ORDER BY date`,
    removing
      ? [companyId, invoiceId, payment.id]
      : [companyId, invoiceId, uaeToday(payment.date), payment.appliedAmount]
  );
  if (!rows.length) return;
  await lockVatReturns(tx, companyId, "shared");
  for (const { date } of rows) {
    const period = await findFiledVatPeriod(tx, companyId, date);
    if (period) throw vatPeriodFiledError(period, date);
  }
}
