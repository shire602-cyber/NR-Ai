/**
 * Firm receivables: open and overdue A/R per client company, in each company's base currency.
 *
 * This is the settlement rule (`./settlement.ts`) applied to many companies in one grouped
 * query: partial payments, credit notes (both kinds) and applied customer credits reduce the
 * open balance, and each document is converted at its own booking rate. The aging report
 * reads the same fragments, so the figure here ties to GL 1040 for the same date. The firm
 * screens (portfolio, overview, command centre, bookkeeper dashboard) must read this module
 * and never sum `invoices.total` themselves. Revenue is the GL revenue section
 * (`revenueByCompany`), never a sum of invoice totals.
 *
 * Overdue uses the aging rule: due date, else invoice date + 30 days, strictly before `asOf`.
 */
import { pool } from "../db";
import type { IsoDate } from "./dates";
import { uaeToday } from "./dates";
import {
  documentAmountBaseFilsSql,
  localDateSql,
  localDateOnOrAfterSql,
  localDateOnOrBeforeSql,
  receivableOpenSql,
  receivableStatusSql,
} from "./settlement";
import { NOT_CLOSING_SQL, type Queryable } from "./ledger-query";
import { plSection } from "./classify";

export interface CompanyReceivables {
  companyId: string;
  baseCurrency: string;
  /** Open A/R in base-currency fils. */
  openFils: number;
  /** Open A/R past its due date, in base-currency fils. */
  overdueFils: number;
  /** Invoices with an open balance. */
  openCount: number;
  /** Invoices with an open balance past their due date. */
  overdueCount: number;
}

const AS_OF = { asOf: "$2::date" };

/** Open and overdue A/R for each of `companyIds` (companies without any are omitted). */
export async function receivablesByCompany(
  companyIds: string[],
  asOf: IsoDate = uaeToday(),
  q: Queryable = pool
): Promise<Map<string, CompanyReceivables>> {
  const out = new Map<string, CompanyReceivables>();
  if (companyIds.length === 0) return out;
  const due = `COALESCE(${localDateSql("i.due_date")}, ${localDateSql("i.date")} + 30)`;
  const openFils = documentAmountBaseFilsSql("balance.open", "i");
  const { rows } = await q.query(
    `SELECT i.company_id, co.base_currency,
            COALESCE(SUM(${openFils}), 0)::text AS open_fils,
            COALESCE(SUM(${openFils}) FILTER (WHERE ${due} < $2::date), 0)::text AS overdue_fils,
            COUNT(*) FILTER (WHERE balance.open > 0)::int AS open_count,
            COUNT(*) FILTER (WHERE balance.open > 0 AND ${due} < $2::date)::int AS overdue_count
       FROM invoices i
       JOIN companies co ON co.id = i.company_id
       -- Keep the settlement subqueries in the lateral plan so each runs only once per invoice.
       CROSS JOIN LATERAL (SELECT ${receivableOpenSql("i", AS_OF)} AS open OFFSET 0) balance
      WHERE i.company_id = ANY($1::uuid[])
        AND ${receivableStatusSql("i")}
        AND COALESCE(i.invoice_type, 'invoice') <> 'credit_note'
        AND ${localDateOnOrBeforeSql("i.date", AS_OF.asOf)}
      GROUP BY i.company_id, co.base_currency`,
    [companyIds, asOf]
  );
  for (const r of rows as Array<Record<string, string | number>>) {
    out.set(String(r.company_id), {
      companyId: String(r.company_id),
      baseCurrency: String(r.base_currency || "AED"),
      openFils: Number(r.open_fils),
      overdueFils: Number(r.overdue_fils),
      openCount: Number(r.open_count),
      overdueCount: Number(r.overdue_count),
    });
  }
  return out;
}

export interface CompanyRevenue {
  companyId: string;
  baseCurrency: string;
  /** GL revenue (ex-VAT, net of credit notes) in the company's base-currency fils. */
  revenueFils: number;
}

export interface RevenueRange {
  /** Inclusive UAE date; null/absent = from inception. */
  from?: IsoDate | null;
  /** Inclusive UAE date; null/absent = no upper bound. */
  to?: IsoDate | null;
}

/**
 * The one firm "Revenue" definition: posted GL revenue per company for the journal-date range,
 * in each company's base currency (integer fils). It is the P&L "revenue" section
 * (`plSection(...) === "revenue"`: income accounts other than other income / FX gains), so VAT
 * (a liability), credit notes (they debit revenue) and write-offs (never revenue) are handled by
 * the ledger, and closing entries are excluded (`NOT_CLOSING_SQL`). It is invoiced (accrual)
 * revenue, not cash received. Aggregated in SQL per (company, account); a company with no income
 * postings in the range is absent (0).
 */
export async function revenueByCompany(
  companyIds: string[],
  range: RevenueRange = {},
  q: Queryable = pool
): Promise<Map<string, CompanyRevenue>> {
  const out = new Map<string, CompanyRevenue>();
  if (companyIds.length === 0) return out;
  const { rows } = await q.query(
    `SELECT je.company_id, co.base_currency, a.code, a.sub_type,
            COALESCE(SUM(ROUND(jl.credit * 100)), 0)::bigint AS c,
            COALESCE(SUM(ROUND(jl.debit * 100)), 0)::bigint AS d
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id AND a.company_id = je.company_id
       JOIN companies co ON co.id = je.company_id
      WHERE je.company_id = ANY($1::uuid[])
        AND je.status = 'posted'
        AND a.type = 'income'
        AND ($2::date IS NULL OR ${localDateOnOrAfterSql("je.date", "$2::date")})
        AND ($3::date IS NULL OR ${localDateOnOrBeforeSql("je.date", "$3::date")})
        AND ${NOT_CLOSING_SQL}
      GROUP BY je.company_id, co.base_currency, a.id, a.code, a.sub_type`,
    [companyIds, range.from ?? null, range.to ?? null]
  );
  for (const r of rows as Array<Record<string, string | null>>) {
    const section = plSection({
      type: "income",
      subType: r.sub_type ?? null,
      code: r.code ?? "",
      nameEn: "",
    });
    if (section !== "revenue") continue;
    const id = String(r.company_id);
    const prev = out.get(id);
    const fils = Number(r.c) - Number(r.d);
    out.set(id, {
      companyId: id,
      baseCurrency: String(r.base_currency || "AED"),
      revenueFils: (prev ? prev.revenueFils : 0) + fils,
    });
  }
  return out;
}
