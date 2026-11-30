/**
 * Dated revenue and expense totals per client company, in each company's base currency (integer
 * fils). The firm value-ops screens convert these to AED with `fx.convert`
 * (`firmWindowRevenueAed` / `firmWindowExpensesAed`), so a foreign-base client is never summed as
 * if it were AED. Each document is taken at its own booking rate (`documentAmountBaseFilsSql`),
 * the same rule `firm-receivables.ts` uses for paid revenue; this file adds the date window.
 */
import { pool } from "../db";
import type { Queryable } from "./ledger-query";
import { documentAmountBaseFilsSql } from "./settlement";

export interface CompanyWindowTotal {
  companyId: string;
  baseCurrency: string;
  /** Base-currency fils. */
  fils: number;
}

export interface TotalsWindow {
  /** Inclusive lower bound. */
  from: Date;
  /** Exclusive upper bound; open-ended when omitted. */
  to?: Date;
}

function toMap(rows: Array<Record<string, string>>): Map<string, CompanyWindowTotal> {
  const out = new Map<string, CompanyWindowTotal>();
  for (const r of rows) {
    out.set(String(r.company_id), {
      companyId: String(r.company_id),
      baseCurrency: String(r.base_currency || "AED"),
      fils: Number(r.total_fils),
    });
  }
  return out;
}

/**
 * Invoice totals dated inside `window`. `paid` counts only fully settled invoices (status
 * 'paid', not cash received); `billed` counts every invoice that is not void. Credit-note
 * documents are left out of `paid` revenue (as in `paidRevenueByCompany`) and netted in `billed`.
 */
export async function invoiceTotalsByCompany(
  companyIds: string[],
  window: TotalsWindow,
  basis: "paid" | "billed",
  q: Queryable = pool
): Promise<Map<string, CompanyWindowTotal>> {
  if (companyIds.length === 0) return new Map();
  const statusSql =
    basis === "paid"
      ? `i.status = 'paid' AND COALESCE(i.invoice_type, 'invoice') <> 'credit_note'`
      : `i.status <> 'void'`;
  const { rows } = await q.query(
    `SELECT i.company_id, co.base_currency,
            COALESCE(SUM(${documentAmountBaseFilsSql("i.total", "i")}), 0)::text AS total_fils
       FROM invoices i
       JOIN companies co ON co.id = i.company_id
      WHERE i.company_id = ANY($1::uuid[])
        AND ${statusSql}
        AND i.date >= $2::timestamp
        AND ($3::timestamp IS NULL OR i.date < $3::timestamp)
      GROUP BY i.company_id, co.base_currency`,
    [companyIds, window.from.toISOString(), window.to ? window.to.toISOString() : null]
  );
  return toMap(rows as Array<Record<string, string>>);
}

/** Receipt totals (amount plus VAT) created inside `window`. */
export async function receiptTotalsByCompany(
  companyIds: string[],
  window: TotalsWindow,
  q: Queryable = pool
): Promise<Map<string, CompanyWindowTotal>> {
  if (companyIds.length === 0) return new Map();
  const { rows } = await q.query(
    `SELECT r.company_id, co.base_currency,
            COALESCE(SUM(${documentAmountBaseFilsSql(
              "COALESCE(r.amount, 0) + COALESCE(r.vat_amount, 0)",
              "r"
            )}), 0)::text AS total_fils
       FROM receipts r
       JOIN companies co ON co.id = r.company_id
      WHERE r.company_id = ANY($1::uuid[])
        AND r.created_at >= $2::timestamp
        AND ($3::timestamp IS NULL OR r.created_at < $3::timestamp)
      GROUP BY r.company_id, co.base_currency`,
    [companyIds, window.from.toISOString(), window.to ? window.to.toISOString() : null]
  );
  return toMap(rows as Array<Record<string, string>>);
}
