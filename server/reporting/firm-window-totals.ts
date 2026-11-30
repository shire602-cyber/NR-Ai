/**
 * Dated receipt (expense) totals per client company, in each company's base currency (integer
 * fils). The firm value-ops screens convert these to AED with `fx.convert`
 * (`firmWindowExpensesAed`), so a foreign-base client is never summed as if it were AED. Each
 * document is taken at its own booking rate (`documentAmountBaseFilsSql`). Revenue is not here:
 * the one firm revenue definition is `revenueByCompany` in `firm-receivables.ts` (T-137).
 */
import { pool } from "../db";
import type { Queryable } from "./ledger-query";
import { documentAmountBaseFilsSql } from "./settlement";

export interface CompanyWindowTotal {
  companyId: string;
  baseCurrency: string;
  /** Base-currency fils. */
  fils: number;
  /**
   * Documents in a currency other than the base with no resolved booking rate (stored rate 1,
   * no rate source). Their face value is not a base amount, so the total is unknown when > 0.
   */
  unresolvedCount: number;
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
      unresolvedCount: Number(r.unresolved_count ?? 0),
    });
  }
  return out;
}

/**
 * Receipt totals created inside `window`, ex-VAT (`amount` only), the same basis as firm revenue
 * (GL revenue excludes VAT) so revenue minus expenses is like for like. The unresolved-FX check
 * still looks at amount plus VAT: any non-zero document in a foreign currency without a rate counts.
 */
export async function receiptTotalsByCompany(
  companyIds: string[],
  window: TotalsWindow,
  q: Queryable = pool
): Promise<Map<string, CompanyWindowTotal>> {
  if (companyIds.length === 0) return new Map();
  const { rows } = await q.query(
    `SELECT r.company_id, co.base_currency,
            COALESCE(SUM(${documentAmountBaseFilsSql("COALESCE(r.amount, 0)", "r")}), 0)::text AS total_fils,
            COUNT(*) FILTER (WHERE COALESCE(r.currency, co.base_currency) <> co.base_currency
                               AND r.exchange_rate_source IS NULL
                               AND COALESCE(NULLIF(r.exchange_rate, 0), 1) = 1
                               AND COALESCE(r.amount, 0) + COALESCE(r.vat_amount, 0) <> 0)::text AS unresolved_count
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
