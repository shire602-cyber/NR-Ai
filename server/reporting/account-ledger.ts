/**
 * T-461: the single-account ledger (the drill-down behind a trial balance or balance sheet row).
 *
 * Everything is computed in SQL in integer fils: the opening balance, the period totals, the
 * running balance (a window function) and the page of rows. Date bounds are UAE calendar dates
 * ("YYYY-MM-DD") compared with the entry's UAE-local date (ENTRY_LOCAL_DATE_SQL), exactly like the
 * trial balance and statements, so an entry at 20:00Z on 31 March (1 April in the UAE) falls in April.
 *
 * Closing entries: the previous implementation listed them (it filtered on status = 'posted' only)
 * and a drill-down of a closed-out expense account should show the close, so they are included by
 * default and flagged with `isClosingEntry`. Pass `includeClosing: false` for the statement basis
 * (the one the trial balance uses), which then ties to `trialBalance` for any date.
 */
import type { QueryResultRow } from "pg";
import { pool } from "../db";
import { DomainError } from "../errors";
import {
  CLOSING_ENTRY_SQL,
  ENTRY_LOCAL_DATE_SQL,
  NOT_CLOSING_SQL,
  aed,
  runReportReads,
  type Fils,
  type Queryable,
} from "./ledger-query";
import type { IsoDate } from "./dates";
import { localDateBeforeSql, localDateOnOrAfterSql, localDateOnOrBeforeSql } from "./settlement";

/** Rows returned in `allEntries` (feeds the client CSV / PDF export). */
export const ACCOUNT_LEDGER_ALL_ENTRIES_CAP = 50_000;
/** Largest page the route accepts. */
export const ACCOUNT_LEDGER_MAX_LIMIT = 1000;
/** Page size when the caller sends none (or an invalid one). */
export const ACCOUNT_LEDGER_DEFAULT_LIMIT = 50;

export interface AccountLedgerOptions {
  /** Inclusive UAE date; null = from inception. */
  from?: IsoDate | null;
  /** Inclusive UAE date; null = no upper bound. */
  to?: IsoDate | null;
  search?: string | null;
  /** Page size, clamped to 1..ACCOUNT_LEDGER_MAX_LIMIT; omitted or invalid = the default (50). */
  limit?: number | null;
  offset?: number | null;
  /** Default true (see the file header). */
  includeClosing?: boolean;
  /**
   * Also read `allEntries` (every matching row up to the cap, for CSV / PDF export). Default
   * false: a normal page view reads only its page plus the totals, never the full set.
   */
  includeAll?: boolean;
  /** Test seam: lowers the `allEntries` cap (default ACCOUNT_LEDGER_ALL_ENTRIES_CAP). */
  allEntriesCap?: number;
}

export interface AccountLedgerEntry {
  id: string;
  /** Entry timestamp, ISO text of the stored UTC wall clock. */
  date: string;
  /** The entry's UAE calendar date. */
  localDate: string;
  entryNumber: string;
  description: string;
  lineKey: string | null;
  lineParams: Record<string, string> | null;
  debit: number;
  credit: number;
  runningBalance: number;
  journalEntryId: string;
  journalLineId: string;
  memo: string | null;
  memoKey: string | null;
  memoParams: Record<string, string> | null;
  source: string;
  status: string;
  isClosingEntry: boolean;
}

export interface AccountLedgerResult {
  entries: AccountLedgerEntry[];
  allEntries: AccountLedgerEntry[];
  /** True when more than ACCOUNT_LEDGER_ALL_ENTRIES_CAP rows matched; `allEntries` is cut. */
  truncated: boolean;
  openingBalance: number;
  totalDebit: number;
  totalCredit: number;
  closingBalance: number;
  /** Exact number of matching rows. */
  totalCount: number;
}

function likePattern(search: string): string {
  return `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** A whole number clamped to [min, max]; anything else (NaN, null, a fraction) is the fallback. */
function boundedInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** One posted account line's SQL filter; params $1 company, $2 account, $3 from, $4 to, $5 closing, $6 search. */
const FILTER_SQL = `je.company_id = $1
        AND jl.account_id = $2
        AND je.status = 'posted'
        AND ($5::boolean OR ${NOT_CLOSING_SQL})`;
const IN_RANGE_SQL = `($3::date IS NULL OR ${localDateOnOrAfterSql("je.date", "$3::date")})
        AND ($4::date IS NULL OR ${localDateOnOrBeforeSql("je.date", "$4::date")})`;
const SEARCH_SQL = `($6::text IS NULL
          OR je.entry_number ILIKE $6::text
          OR je.memo ILIKE $6::text
          OR jl.description ILIKE $6::text)`;

const ROW_COLUMNS = `jl.id AS line_id, je.id AS entry_id, je.entry_number, je.memo, je.memo_key,
            je.memo_params, je.source, je.status,
            jl.description AS line_description, jl.line_key, jl.line_params,
            to_char(je.date, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ts,
            ${ENTRY_LOCAL_DATE_SQL}::text AS local_date,
            COALESCE(ROUND(jl.debit * 100), 0)::bigint AS dr,
            COALESCE(ROUND(jl.credit * 100), 0)::bigint AS cr,
            ${CLOSING_ENTRY_SQL} AS is_closing,
            je.date AS sort_ts, ${ENTRY_LOCAL_DATE_SQL} AS sort_local`;

/** Rows with their running balance (opening + every earlier filtered row), ordered for display. */
function rowsSql(withPaging: boolean): string {
  return `SELECT x.*
       FROM (
         SELECT ${ROW_COLUMNS},
                $7::bigint + SUM($8::int * (COALESCE(ROUND(jl.debit * 100), 0)::bigint
                                            - COALESCE(ROUND(jl.credit * 100), 0)::bigint))
                  OVER (ORDER BY ${ENTRY_LOCAL_DATE_SQL}, je.date, je.entry_number, jl.id
                        ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS rb
           FROM journal_lines jl
           JOIN journal_entries je ON je.id = jl.entry_id
          WHERE ${FILTER_SQL}
            AND ${IN_RANGE_SQL}
            AND ${SEARCH_SQL}
       ) x
      ORDER BY x.sort_local, x.sort_ts, x.entry_number, x.line_id
      ${withPaging ? "LIMIT $9 OFFSET $10" : "LIMIT $9"}`;
}

function toEntry(r: QueryResultRow): AccountLedgerEntry {
  return {
    id: r.line_id,
    date: r.ts,
    localDate: r.local_date,
    entryNumber: r.entry_number,
    description: r.line_description || r.memo || "",
    // The stored key of the line's own description (null when the row shows the entry memo).
    lineKey: r.line_description ? (r.line_key ?? null) : null,
    lineParams: r.line_description ? (r.line_params ?? null) : null,
    debit: aed(Number(r.dr)),
    credit: aed(Number(r.cr)),
    runningBalance: aed(Number(r.rb)),
    journalEntryId: r.entry_id,
    journalLineId: r.line_id,
    memo: r.memo ?? null,
    memoKey: r.memo_key ?? null,
    memoParams: r.memo_params ?? null,
    source: r.source,
    status: r.status,
    isClosingEntry: r.is_closing === true,
  };
}

export async function accountLedger(
  companyId: string,
  accountId: string,
  opts: AccountLedgerOptions = {},
  q: Queryable = pool
): Promise<AccountLedgerResult> {
  const { rows: acc } = await q.query(
    `SELECT type FROM accounts WHERE id = $1 AND company_id = $2`,
    [accountId, companyId]
  );
  if (!acc[0]) throw new DomainError("NOT_FOUND", 404, undefined, "Not found");
  // Asset and expense accounts are debit-normal; every other type is credit-normal.
  const sign = acc[0].type === "asset" || acc[0].type === "expense" ? 1 : -1;

  const from = opts.from ?? null;
  const to = opts.to ?? null;
  const includeClosing = opts.includeClosing !== false;
  const search = opts.search && opts.search.length > 0 ? likePattern(opts.search) : null;
  const allCap = boundedInt(
    opts.allEntriesCap,
    1,
    ACCOUNT_LEDGER_ALL_ENTRIES_CAP,
    ACCOUNT_LEDGER_ALL_ENTRIES_CAP
  );
  const pageLimit = boundedInt(
    opts.limit,
    1,
    ACCOUNT_LEDGER_MAX_LIMIT,
    ACCOUNT_LEDGER_DEFAULT_LIMIT
  );
  const offset = boundedInt(opts.offset, 0, Number.MAX_SAFE_INTEGER, 0);

  const base = [companyId, accountId, from, to, includeClosing, search];

  // Opening balance: everything before `from` (never search-filtered, like the old behaviour).
  const openingRead = async (): Promise<Fils> => {
    if (!from) return 0;
    const { rows } = await q.query(
      `SELECT COALESCE(SUM(ROUND(jl.debit * 100) - ROUND(jl.credit * 100)), 0)::bigint AS net
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
        WHERE ${FILTER_SQL}
          AND ${localDateBeforeSql("je.date", "$3::date")}
          AND $4::date IS NULL AND $6::text IS NULL`,
      [companyId, accountId, from, null, includeClosing, null]
    );
    return sign * Number(rows[0]?.net ?? 0);
  };
  const totalsRead = async () => {
    const { rows } = await q.query(
      `SELECT COUNT(*)::bigint AS n,
              COALESCE(SUM(ROUND(jl.debit * 100)), 0)::bigint AS d,
              COALESCE(SUM(ROUND(jl.credit * 100)), 0)::bigint AS c
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
        WHERE ${FILTER_SQL}
          AND ${IN_RANGE_SQL}
          AND ${SEARCH_SQL}`,
      base
    );
    return {
      count: Number(rows[0].n),
      debit: Number(rows[0].d),
      credit: Number(rows[0].c),
    };
  };

  const [opening, totals] = await runReportReads<[Fils, Awaited<ReturnType<typeof totalsRead>>]>(
    q,
    openingRead,
    totalsRead
  );

  const pageRead = async () => {
    const { rows } = await q.query(rowsSql(true), [...base, opening, sign, pageLimit, offset]);
    return rows.map(toEntry);
  };
  const allRead = async () => {
    const { rows } = await q.query(rowsSql(false), [...base, opening, sign, allCap + 1]);
    return rows.map(toEntry);
  };
  const [entries, allPlusOne] = opts.includeAll
    ? await runReportReads<[AccountLedgerEntry[], AccountLedgerEntry[]]>(q, pageRead, allRead)
    : [await pageRead(), [] as AccountLedgerEntry[]];

  const truncated = allPlusOne.length > allCap;
  const net = sign * (totals.debit - totals.credit);
  return {
    entries,
    allEntries: truncated ? allPlusOne.slice(0, allCap) : allPlusOne,
    truncated,
    openingBalance: aed(opening),
    totalDebit: aed(totals.debit),
    totalCredit: aed(totals.credit),
    closingBalance: aed(opening + net),
    totalCount: totals.count,
  };
}
