/**
 * Sales by Product/Service (T-121). Grouped in SQL from the stored invoice lines, never in Node:
 *  - the amount is the line's stored net_amount (after the line discount and the allocated
 *    document discount), in integer fils; a legacy line without net_amount is repriced from its
 *    quantity, price and stored discounts;
 *  - a credit note's lines carry negative net and quantity and a "[Credit] " description prefix, so
 *    they net against the same product/service instead of listing as separate rows;
 *  - VAT is the tax charged on that net at the line's rate (standard-rated lines only, none on a
 *    reverse-charge document; margin-scheme lines tax the margin);
 *  - AED comes from the rate stored on the document when it was issued, the rate the ledger posted
 *    revenue at, so the total ties to P&L revenue. The base-currency documents use 1.
 * Draft, void and cancelled documents are excluded, like the ledger.
 */
import { pool } from "../db";
import { filsToNumber } from "../../shared/money";
import type { Queryable } from "./ledger-query";

export interface SalesByProductRow {
  productService: string;
  invoiceCount: number;
  lineCount: number;
  quantity: number;
  amountAed: number;
  vatAed: number;
  averageUnitPriceAed: number;
  supplyTypes: string[];
}

export interface SalesByProductReport {
  rows: SalesByProductRow[];
  totals: {
    productServiceCount: number;
    invoiceCount: number;
    creditNoteCount: number;
    lineCount: number;
    quantity: number;
    amountAed: number;
    vatAed: number;
    topProductServiceShare: number;
  };
}

type SalesRow = Record<string, string | number | string[] | null>;

const round2 = (n: number) => Math.round(n * 100) / 100;

const LABEL_SQL = `COALESCE(NULLIF(btrim(regexp_replace(
  CASE WHEN i.invoice_type = 'credit_note'
       THEN regexp_replace(l.description, '^[[:space:]]*\\[Credit\\][[:space:]]*', '')
       ELSE l.description END,
  '[[:space:]]+', ' ', 'g')), ''), 'Unlabeled item')`;

export async function salesByProductService(
  companyId: string,
  range: { from?: Date; to?: Date },
  q: Queryable = pool
): Promise<SalesByProductReport> {
  const params: unknown[] = [companyId];
  let where = "";
  if (range.from) {
    params.push(range.from.toISOString());
    where += ` AND i.date >= $${params.length}::timestamp`;
  }
  if (range.to) {
    params.push(range.to.toISOString());
    where += ` AND i.date <= $${params.length}::timestamp`;
  }

  // Per line, in fils (numeric): signed net, charged VAT and the AED rate of the document.
  const result = await q.query(
    `WITH ln AS (
       SELECT i.id AS invoice_id,
              (i.invoice_type = 'credit_note') AS is_credit,
              ${LABEL_SQL} AS label,
              l.quantity::numeric AS quantity,
              COALESCE(l.vat_supply_type, 'standard_rated') AS supply_type,
              CASE WHEN upper(btrim(COALESCE(NULLIF(btrim(i.currency), ''), c.base_currency, 'AED')))
                        = upper(btrim(COALESCE(NULLIF(btrim(c.base_currency), ''), 'AED')))
                   THEN 1::numeric
                   WHEN i.exchange_rate > 0 THEN i.exchange_rate::numeric
                   ELSE 1::numeric END AS fx,
              CASE WHEN i.reverse_charge OR COALESCE(l.vat_supply_type, 'standard_rated') <> 'standard_rated'
                   THEN 0::numeric ELSE l.vat_rate::numeric END AS vat_rate,
              CASE WHEN i.invoice_type = 'credit_note' THEN -1 ELSE 1 END AS sign,
              COALESCE(l.net_amount, 0)::numeric * 100 AS stored_net,
              (l.net_amount IS NULL) AS legacy,
              (abs(l.quantity::numeric * l.unit_price) - abs(COALESCE(l.discount_amount, 0))
                 - abs(COALESCE(l.document_discount_amount, 0))) * 100 AS legacy_net,
              l.margin_scheme,
              COALESCE(l.margin_purchase_cost, 0)::numeric * 100 AS margin_cost
         FROM invoices i
         JOIN companies c ON c.id = i.company_id
         JOIN invoice_lines l ON l.invoice_id = i.id
        WHERE i.company_id = $1
          AND i.status NOT IN ('draft', 'void', 'cancelled')${where}
     ), net AS (
       SELECT *,
              CASE WHEN legacy THEN sign * legacy_net ELSE stored_net END AS net_fils
         FROM ln
     ), priced AS (
       SELECT *,
              CASE WHEN margin_scheme
                   THEN sign * round(GREATEST(0, abs(net_fils) - margin_cost) * vat_rate)
                   ELSE sign * round(abs(net_fils) * vat_rate) END AS vat_fils
         FROM net
     )
     SELECT label,
            COUNT(DISTINCT invoice_id) FILTER (WHERE NOT is_credit) AS invoice_count,
            COUNT(DISTINCT invoice_id) FILTER (WHERE is_credit) AS credit_count,
            COUNT(*) AS line_count,
            SUM(quantity) AS quantity,
            SUM(sign(net_fils) * round(abs(net_fils) * fx))::text AS amount_fils,
            SUM(sign(vat_fils) * round(abs(vat_fils) * fx))::text AS vat_fils,
            array_agg(DISTINCT supply_type ORDER BY supply_type) AS supply_types
       FROM priced
      GROUP BY label`,
    params
  );

  const docs = await q.query(
    `SELECT COUNT(DISTINCT i.id) FILTER (WHERE i.invoice_type <> 'credit_note') AS invoices,
            COUNT(DISTINCT i.id) FILTER (WHERE i.invoice_type = 'credit_note') AS credits,
            COUNT(l.id) AS lines
       FROM invoices i JOIN invoice_lines l ON l.invoice_id = i.id
      WHERE i.company_id = $1 AND i.status NOT IN ('draft', 'void', 'cancelled')${where}`,
    params
  );

  const rows = (result.rows as unknown as SalesRow[])
    .map((r) => {
      const quantity = Number(r.quantity) || 0;
      const amount = filsToNumber(Number(r.amount_fils) || 0);
      return {
        productService: String(r.label),
        invoiceCount: Number(r.invoice_count) || 0,
        lineCount: Number(r.line_count) || 0,
        quantity: round2(quantity),
        amountAed: amount,
        vatAed: filsToNumber(Number(r.vat_fils) || 0),
        averageUnitPriceAed: quantity > 0 ? round2(amount / quantity) : 0,
        supplyTypes: (r.supply_types as string[] | null) ?? [],
      };
    })
    .sort((a, b) => b.amountAed - a.amountAed || a.productService.localeCompare(b.productService));

  const totalFils = (result.rows as unknown as SalesRow[]).reduce(
    (s, r) => s + (Number(r.amount_fils) || 0),
    0
  );
  const vatFils = (result.rows as unknown as SalesRow[]).reduce(
    (s, r) => s + (Number(r.vat_fils) || 0),
    0
  );
  const totalAmount = filsToNumber(totalFils);
  const d = (docs.rows as unknown as SalesRow[])[0] ?? {};
  return {
    rows,
    totals: {
      productServiceCount: rows.length,
      invoiceCount: Number(d.invoices) || 0,
      creditNoteCount: Number(d.credits) || 0,
      lineCount: Number(d.lines) || 0,
      quantity: round2(rows.reduce((s, r) => s + r.quantity, 0)),
      amountAed: totalAmount,
      vatAed: filsToNumber(vatFils),
      topProductServiceShare:
        totalAmount > 0 && rows[0] ? round2((rows[0].amountAed / totalAmount) * 100) : 0,
    },
  };
}
