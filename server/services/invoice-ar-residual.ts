/**
 * T-494: what the ledger still holds on A/R (1040) for one foreign-currency invoice, and how many
 * settlements have rounded against it. Reading only; every journal write stays in server/ledger.
 *
 * Every source that moves an invoice's A/R is included, so the residual cap (T-483) sees the same
 * balance the settlement rule (server/reporting/settlement.ts) closes:
 *   - the invoice journal and its credit-note invoices (source `invoice`)
 *   - receipts (source `payment`) and their reversals (`payment_reversal` / reversed_entry_id)
 *   - bad-debt write-offs (source `invoice_write_off`) and their reinstatement reversals
 *   - customer-credit applications (source `customer_credit`, via customer_credit_allocations)
 *   - legacy `credit_notes` rows posted against the invoice (journal_entry_id)
 */
import { sql } from "drizzle-orm";
import { rowsFromResult } from "../db";
import type { LedgerTx } from "../ledger";

/** Base shortfall (fils) always treated as rate rounding, however few settlements there were. */
export const RESIDUAL_CAP_BASE_FILS = 5;
/** Hard ceiling on the shortfall the cap may absorb, however many settlements there were. */
export const MAX_SHORTFALL_FILS = 100;

/**
 * Largest A/R shortfall (fils) that still counts as rounding: 5 fils plus half a fil per earlier
 * currency-converting settlement (each half-up conversion of a part payment, credit application or
 * credit note is out by at most half a fil against the invoice's single booking conversion),
 * never more than 100 fils. Beyond it the ledger is
 * missing A/R for another reason and the cap must not hide it as FX.
 */
export function maxResidualShortfallFils(priorSettlements: number): number {
  const n = Math.max(0, Math.trunc(priorSettlements));
  return Math.min(MAX_SHORTFALL_FILS, RESIDUAL_CAP_BASE_FILS + Math.ceil(n / 2));
}

export async function loadInvoiceArResidual(
  tx: LedgerTx,
  args: { companyId: string; invoiceId: string; receivableAccountId: string }
): Promise<{ residualAed: number | null; priorSettlements: number }> {
  const { companyId, invoiceId, receivableAccountId } = args;
  const res = await tx.execute(sql`
    WITH docs AS (
      SELECT je.id FROM journal_entries je
       WHERE je.company_id = ${companyId} AND je.status = 'posted' AND (
             (je.source IN ('invoice', 'payment', 'invoice_write_off') AND je.source_id = ${invoiceId})
          OR (je.source = 'invoice' AND je.source_id IN (
                SELECT id FROM invoices WHERE original_invoice_id = ${invoiceId}
                   AND company_id = ${companyId} AND invoice_type = 'credit_note'))
          OR (je.source IN ('customer_credit', 'customer_deposit') AND je.source_id IN (
                SELECT id FROM customer_credit_allocations
                 WHERE invoice_id = ${invoiceId} AND company_id = ${companyId}))
          OR je.id IN (SELECT journal_entry_id FROM credit_notes
                        WHERE invoice_id = ${invoiceId} AND company_id = ${companyId}
                          AND journal_entry_id IS NOT NULL))
    )
    SELECT COALESCE(SUM(jl.debit - jl.credit), 0)::text AS residual,
           ((SELECT COUNT(*) FROM invoice_payments
              WHERE invoice_id = ${invoiceId} AND company_id = ${companyId} AND amount > 0
                AND method NOT IN ('payment_reversal', 'write_off_reinstatement'))
          + (SELECT COUNT(*) FROM customer_credit_allocations
              WHERE invoice_id = ${invoiceId} AND company_id = ${companyId} AND kind = 'apply')
          + (SELECT COUNT(*) FROM invoices
              WHERE original_invoice_id = ${invoiceId} AND company_id = ${companyId}
                AND invoice_type = 'credit_note'
                AND status NOT IN ('draft', 'void', 'cancelled')))::text AS n
      FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
     WHERE jl.account_id = ${receivableAccountId}
       AND je.company_id = ${companyId} AND je.status = 'posted'
       AND (je.id IN (SELECT id FROM docs)
            OR je.reversed_entry_id IN (SELECT id FROM docs)
            OR (je.source IN ('reversal', 'payment_reversal')
                AND (je.source_id IN (SELECT id FROM docs) OR je.source_id = ${invoiceId})))
  `);
  const row = rowsFromResult<{ residual: string; n: string }>(res)[0];
  const r = Number(row?.residual);
  return {
    residualAed: Number.isFinite(r) ? r : null,
    priorSettlements: Number(row?.n ?? 0) || 0,
  };
}

/**
 * T-494: the base A/R credit (fils) for a customer-credit application against a foreign invoice.
 * Never more than the ledger residual, and exactly the residual when the application settles the
 * invoice in full, provided the gap is rounding-sized (see maxResidualShortfallFils); otherwise
 * the plain converted amount, so a genuinely missing A/R balance is never hidden as FX.
 */
export function capApplyArBaseFils(args: {
  arBaseFils: number;
  residualFils: number | null;
  settlesInFull: boolean;
  priorSettlements: number;
}): number {
  const { arBaseFils, residualFils } = args;
  if (residualFils == null) return arBaseFils;
  const residual = Math.max(residualFils, 0);
  const gap = Math.abs(arBaseFils - residual);
  if (gap > maxResidualShortfallFils(args.priorSettlements)) return arBaseFils;
  if (arBaseFils > residual) return residual;
  return args.settlesInFull ? residual : arBaseFils;
}
