/**
 * The one place the reporting kernel reads the ledger. All sums are done in
 * SQL in integer fils (ROUND(x * 100)) so no float accumulation reaches a
 * report; conversion back to major units of the company's base currency happens once,
 * at the edge (`aed()`, kept for its historical name).
 */
import { depositApplicationVatDateSql, salesTaxPointSql } from "../tax/sales-tax-point";
import type { QueryResultRow } from "pg";
import { pool } from "../db";
import { DomainError } from "../errors";
import { baseCurrencyOf } from "../ledger/currency";
import { addDays, type IsoDate } from "./dates";
import { localDateOnOrAfterSql, localDateOnOrBeforeSql } from "./settlement";

const POOL_READS = Symbol("pool reads");

export interface Queryable {
  query: (text: string, params?: unknown[]) => Promise<{ rows: QueryResultRow[] }>;
  [POOL_READS]?: boolean;
}

function supportsConcurrentReads(q: Queryable): boolean {
  return q === pool || q[POOL_READS] === true;
}

/** The pool can run independent reads in parallel; a caller's transaction has one connection. */
export async function runReportReads<T extends unknown[]>(
  q: Queryable,
  ...reads: { [K in keyof T]: () => Promise<T[K]> }
): Promise<T> {
  if (supportsConcurrentReads(q)) return (await Promise.all(reads.map((read) => read()))) as T;
  const results: unknown[] = [];
  for (const read of reads) results.push(await read());
  return results as T;
}

/**
 * PERF-DASH: a request-scoped read cache over a Queryable. A composite read (the dashboard)
 * calls several kernel functions that each load the chart of accounts, the company settings
 * and the same as-of trial balance; through this wrapper an identical query (same SQL text and
 * parameters) runs once and every caller receives its own copy of the rows. Use it only for a
 * single read-only request: it never sees writes made after the first read.
 */
export function memoQueryable(q: Queryable = pool): Queryable {
  const cache = new Map<string, Promise<{ rows: QueryResultRow[] }>>();
  return {
    [POOL_READS]: supportsConcurrentReads(q),
    query(text: string, params?: unknown[]) {
      const key = `${text}\u0000${JSON.stringify(params ?? [])}`;
      let hit = cache.get(key);
      if (!hit) {
        hit = q.query(text, params);
        cache.set(key, hit);
        hit.catch(() => cache.delete(key));
      }
      return hit.then((r) => ({ ...r, rows: r.rows.map((row) => ({ ...row })) }));
    },
  };
}

/** Journal sources that mark closing / year-end entries. */
export const CLOSING_ENTRY_SOURCES = ["year_end_close", "closing", "period_close"] as const;
export const YEAR_END_CLOSE_SOURCE = "year_end_close";

/**
 * SQL predicate (alias `je`) that is TRUE for closing entries: the tagged
 * year-end close plus legacy month-end closings (source 'system', memo
 * "Closing entries for ..."). Statements are correct by computation, so these
 * entries are excluded from every statement query: they would otherwise zero
 * the P&L (R08-02) and be double counted by the retained-earnings roll-forward.
 */
export const CLOSING_ENTRY_SQL = `(je.source IN ('year_end_close','closing','period_close') OR (je.source = 'system' AND COALESCE(je.memo, '') LIKE 'Closing entries for %'))`;
export const NOT_CLOSING_SQL = `NOT ${CLOSING_ENTRY_SQL}`;

/**
 * D1 (N2): SQL predicate (alias `je`) that is TRUE for a go-live opening-balance entry: the opening
 * trial balance, the opening documents (open invoices / bills), the opening stock, the asset
 * register's opening capitalisation and the opening gratuity provision. They are all posted with
 * `entry_kind = 'opening'`; opening stock and opening register capitalisations posted before
 * D1 carry kind 'standard' and are recognised by their Opening Balance Equity (3040) leg. A
 * reversal of an opening entry is part of the opening position too. These entries are the
 * position the books start from, not transactions of the period: the cash-flow statement treats
 * them as the opening position (IAS 7.45: opening cash is the cash at the start).
 */
export const OPENING_ENTRY_SQL = `(je.entry_kind = 'opening'
  OR (je.source IN ('inventory', 'fixed_asset') AND EXISTS (
        SELECT 1 FROM journal_lines ol JOIN accounts oa ON oa.id = ol.account_id
         WHERE ol.entry_id = je.id AND oa.code = '3040'))
  OR (je.source = 'reversal' AND EXISTS (
        SELECT 1 FROM journal_entries oe
         WHERE oe.reversed_by_entry_id = je.id AND oe.entry_kind = 'opening')))`;

/** UAE-local calendar date of a journal entry (stored as UTC wall-clock). */
export const ENTRY_LOCAL_DATE_SQL = `((je.date + interval '4 hours')::date)`;

export type Fils = number;

/** Minor units -> major-unit number of the base currency, exactly 2dp (single division). */
export function aed(fils: Fils): number {
  const v = fils / 100;
  return Object.is(v, -0) ? 0 : v;
}

export interface ReportAccount {
  id: string;
  code: string;
  nameEn: string;
  nameAr: string | null;
  type: "asset" | "liability" | "equity" | "income" | "expense" | string;
  subType: string | null;
  isActive: boolean;
}

export interface CompanyReportSettings {
  id: string;
  name: string;
  baseCurrency: string;
  fiscalYearStartMonth: number;
}

export async function loadCompany(
  companyId: string,
  q: Queryable = pool
): Promise<CompanyReportSettings> {
  const { rows } = await q.query(
    `SELECT id, name, base_currency,
            COALESCE(fiscal_year_start_month, 1) AS fsm
       FROM companies WHERE id = $1`,
    [companyId]
  );
  if (!rows[0]) throw new DomainError("COMPANY_NOT_FOUND", 404);
  return {
    id: rows[0].id,
    name: rows[0].name,
    baseCurrency: rows[0].base_currency,
    fiscalYearStartMonth: Number(rows[0].fsm) || 1,
  };
}

/** The currency a company's statements are expressed in: its base (functional) currency. */
export async function reportCurrencyOf(companyId: string, q: Queryable = pool): Promise<string> {
  return baseCurrencyOf(await loadCompany(companyId, q));
}

export async function loadAccounts(
  companyId: string,
  q: Queryable = pool
): Promise<ReportAccount[]> {
  const { rows } = await q.query(
    `SELECT id, code, name_en, name_ar, type, sub_type, is_active
       FROM accounts WHERE company_id = $1 ORDER BY code, name_en`,
    [companyId]
  );
  return rows.map((r) => ({
    id: r.id,
    code: r.code ?? "",
    nameEn: r.name_en,
    nameAr: r.name_ar ?? null,
    type: r.type,
    subType: r.sub_type ?? null,
    isActive: r.is_active !== false,
  }));
}

export interface AccountTotals {
  debit: Fils;
  credit: Fils;
  /** Any line carried a foreign currency. */
  hasForeign?: boolean;
}

export interface TotalsOptions {
  /** Inclusive UAE date; null = from inception. */
  from?: IsoDate | null;
  /** Inclusive UAE date; null = no upper bound. */
  to?: IsoDate | null;
  /** Default false: closing entries are excluded from statements. */
  includeClosing?: boolean;
  /**
   * D1 (N2): "exclude" leaves out the go-live opening-balance entries (OPENING_ENTRY_SQL),
   * "only" keeps just them; default: every entry.
   */
  opening?: "exclude" | "only";
}

/** Posted debit/credit totals (fils) per account for the range. */
export async function accountTotals(
  companyId: string,
  opts: TotalsOptions = {},
  q: Queryable = pool
): Promise<Map<string, AccountTotals>> {
  const { rows } = await q.query(
    `SELECT jl.account_id,
            COALESCE(SUM(ROUND(jl.debit * 100)), 0)::bigint AS d,
            COALESCE(SUM(ROUND(jl.credit * 100)), 0)::bigint AS c,
            COALESCE(bool_or(UPPER(COALESCE(jl.foreign_currency, '')) NOT IN
              ('', (SELECT UPPER(c.base_currency) FROM companies c WHERE c.id = $1))), false) AS f
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
      WHERE je.company_id = $1
        AND je.status = 'posted'
        AND ($2::date IS NULL OR ${localDateOnOrAfterSql("je.date", "$2::date")})
        AND ($3::date IS NULL OR ${localDateOnOrBeforeSql("je.date", "$3::date")})
        AND ($4::boolean OR ${NOT_CLOSING_SQL})
        ${opts.opening === "exclude" ? `AND NOT ${OPENING_ENTRY_SQL}` : opts.opening === "only" ? `AND ${OPENING_ENTRY_SQL}` : ""}
      GROUP BY jl.account_id`,
    [companyId, opts.from ?? null, opts.to ?? null, opts.includeClosing === true]
  );
  const out = new Map<string, AccountTotals>();
  for (const r of rows)
    out.set(r.account_id, { debit: Number(r.d), credit: Number(r.c), hasForeign: r.f === true });
  return out;
}

/**
 * PERF-DASH: accountTotals for several contiguous ranges (range i+1 starts the day after range
 * i ends) in one query: element i is exactly accountTotals(companyId, { ...opts, ...ranges[i] }).
 */
export async function accountTotalsByBucket(
  companyId: string,
  ranges: Array<{ from: IsoDate; to: IsoDate }>,
  opts: Omit<TotalsOptions, "from" | "to"> = {},
  q: Queryable = pool
): Promise<Array<Map<string, AccountTotals>>> {
  const out = ranges.map(() => new Map<string, AccountTotals>());
  if (ranges.length === 0) return out;
  const contiguous = ranges.every(
    (r, i) => r.from <= r.to && (i === 0 || r.from === addDays(ranges[i - 1].to, 1))
  );
  if (!contiguous) {
    return Promise.all(ranges.map((r) => accountTotals(companyId, { ...opts, ...r }, q)));
  }
  const { rows } = await q.query(
    `SELECT width_bucket(${ENTRY_LOCAL_DATE_SQL}, $5::date[]) - 1 AS b,
            jl.account_id,
            COALESCE(SUM(ROUND(jl.debit * 100)), 0)::bigint AS d,
            COALESCE(SUM(ROUND(jl.credit * 100)), 0)::bigint AS c,
            COALESCE(bool_or(UPPER(COALESCE(jl.foreign_currency, '')) NOT IN
              ('', (SELECT UPPER(c.base_currency) FROM companies c WHERE c.id = $1))), false) AS f
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
      WHERE je.company_id = $1
        AND je.status = 'posted'
        AND ${localDateOnOrAfterSql("je.date", "$2::date")}
        AND ${localDateOnOrBeforeSql("je.date", "$3::date")}
        AND ($4::boolean OR ${NOT_CLOSING_SQL})
        ${opts.opening === "exclude" ? `AND NOT ${OPENING_ENTRY_SQL}` : opts.opening === "only" ? `AND ${OPENING_ENTRY_SQL}` : ""}
      GROUP BY 1, jl.account_id`,
    [
      companyId,
      ranges[0].from,
      ranges[ranges.length - 1].to,
      opts.includeClosing === true,
      ranges.map((r) => r.from),
    ]
  );
  for (const r of rows)
    out[Number(r.b)].set(r.account_id, {
      debit: Number(r.d),
      credit: Number(r.c),
      hasForeign: r.f === true,
    });
  return out;
}

/** Signed natural balance in fils: debit-normal for asset/expense, credit-normal otherwise. */
export function naturalBalance(type: string, t: AccountTotals | undefined): Fils {
  if (!t) return 0;
  return type === "asset" || type === "expense" ? t.debit - t.credit : t.credit - t.debit;
}

/** income - expense (fils) over a totals map: positive = profit. */
export function netIncomeOf(accounts: ReportAccount[], totals: Map<string, AccountTotals>): Fils {
  let net = 0;
  for (const a of accounts) {
    const t = totals.get(a.id);
    if (!t) continue;
    if (a.type === "income") net += t.credit - t.debit;
    else if (a.type === "expense") net -= t.debit - t.credit;
  }
  return net;
}

export interface LedgerLineRow {
  entryId: string;
  entryNumber: string;
  date: IsoDate;
  memo: string | null;
  memoKey: string | null;
  memoParams: Record<string, string> | null;
  source: string;
  sourceId: string | null;
  accountId: string;
  description: string | null;
  lineKey: string | null;
  lineParams: Record<string, string> | null;
  debit: Fils;
  credit: Fils;
  isClosingEntry: boolean;
}

/** Posted lines in range (optionally for some accounts), ordered by date then entry number. */
export async function ledgerLines(
  companyId: string,
  opts: TotalsOptions & { accountIds?: string[] | null; limit?: number; vatPeriod?: boolean } = {},
  q: Queryable = pool
): Promise<LedgerLineRow[]> {
  const dateSql = opts.vatPeriod
    ? `COALESCE((SELECT ${salesTaxPointSql("si")} FROM invoices si
                   WHERE si.company_id = je.company_id AND si.id = CASE
                     WHEN je.source = 'invoice' THEN je.source_id
                     ELSE (SELECT orig.source_id FROM journal_entries orig
                            WHERE orig.id = COALESCE(je.reversed_entry_id,
                                    CASE WHEN je.source = 'reversal' THEN je.source_id END)
                              AND orig.company_id = je.company_id
                              AND orig.source = 'invoice') END),
        ${depositApplicationVatDateSql(
          "je.company_id",
          `CASE
          WHEN je.reversed_entry_id IS NOT NULL OR je.source = 'reversal'
          THEN (SELECT orig.source_id FROM journal_entries orig
             WHERE orig.id = COALESCE(je.reversed_entry_id,
                     CASE WHEN je.source = 'reversal' THEN je.source_id END)
               AND orig.company_id = je.company_id AND orig.source = 'customer_deposit')
          WHEN je.source = 'customer_deposit' THEN je.source_id END`
        )},
        ${ENTRY_LOCAL_DATE_SQL})`
    : ENTRY_LOCAL_DATE_SQL;
  const { rows } = await q.query(
    `SELECT je.id AS entry_id, je.entry_number, ${dateSql}::text AS d, je.memo,
            je.memo_key, je.memo_params,
            je.source, je.source_id, jl.account_id, jl.description,
            jl.line_key, jl.line_params,
            ROUND(jl.debit * 100)::bigint AS dr, ROUND(jl.credit * 100)::bigint AS cr,
            ${CLOSING_ENTRY_SQL} AS is_closing
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
      WHERE je.company_id = $1
        AND je.status = 'posted'
        AND ($2::date IS NULL OR ${dateSql} >= $2::date)
        AND ($3::date IS NULL OR ${dateSql} <= $3::date)
        AND ($4::boolean OR ${NOT_CLOSING_SQL})
        AND ($5::uuid[] IS NULL OR jl.account_id = ANY($5::uuid[]))
      ORDER BY je.date, je.entry_number, jl.id
      LIMIT $6`,
    [
      companyId,
      opts.from ?? null,
      opts.to ?? null,
      opts.includeClosing === true,
      opts.accountIds && opts.accountIds.length ? opts.accountIds : null,
      opts.limit ?? 50_000,
    ]
  );
  return rows.map((r) => ({
    entryId: r.entry_id,
    entryNumber: r.entry_number,
    date: r.d,
    memo: r.memo ?? null,
    memoKey: r.memo_key ?? null,
    memoParams: r.memo_params ?? null,
    source: r.source,
    sourceId: r.source_id ?? null,
    accountId: r.account_id,
    description: r.description ?? null,
    lineKey: r.line_key ?? null,
    lineParams: r.line_params ?? null,
    debit: Number(r.dr),
    credit: Number(r.cr),
    isClosingEntry: r.is_closing === true,
  }));
}
