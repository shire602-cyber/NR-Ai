/**
 * T-1099: rebuild a saved response from the ids stored under a request key, by normal scoped reads
 * (company filter on every query). The first request's figures are not stored; a replay shows the
 * records as they are now. A record that was voided, reversed or deleted since is refused (409), so a
 * replay never reports a posting that no longer stands and never posts again.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { invoicePayments, invoices, inventoryMovements } from "@shared/schema";
import { db, pool } from "../db";
import { fromFils, toFils } from "../../shared/money";
import { PAYMENT_REVERSAL_METHOD } from "../reporting/settlement";
import { markPaymentReversals } from "./payment-reversal-markers";
import { requestResultGone, type RequestKeyResult } from "./request-keys";

export function idOf(result: RequestKeyResult, name: string): string {
  const v = result[name];
  if (typeof v !== "string" || !v) throw requestResultGone();
  return v;
}

export function idsOf(result: RequestKeyResult, name: string): string[] {
  const v = result[name];
  if (!Array.isArray(v)) throw requestResultGone();
  return v;
}

/** Receipt rows of this company that still stand (not deleted by a same-day void, not reversed). */
export async function liveInvoicePayments(companyId: string, paymentIds: string[]) {
  if (paymentIds.length === 0) throw requestResultGone();
  const rows = await db
    .select()
    .from(invoicePayments)
    .where(and(eq(invoicePayments.companyId, companyId), inArray(invoicePayments.id, paymentIds)));
  if (rows.length !== new Set(paymentIds).size) throw requestResultGone();
  const reversals = await db
    .select({ reference: invoicePayments.reference })
    .from(invoicePayments)
    .where(
      and(
        eq(invoicePayments.companyId, companyId),
        eq(invoicePayments.method, PAYMENT_REVERSAL_METHOD),
        inArray(invoicePayments.reference, paymentIds)
      )
    );
  if (reversals.length > 0) throw requestResultGone();
  return rows;
}

export async function invoicePaymentReplay(companyId: string, result: RequestKeyResult) {
  const invoiceId = idOf(result, "invoiceId");
  const [payment] = await liveInvoicePayments(companyId, [idOf(result, "paymentId")]);
  const [invoice] = await db
    .select()
    .from(invoices)
    .where(and(eq(invoices.id, invoiceId), eq(invoices.companyId, companyId)));
  if (!invoice || payment.invoiceId !== invoice.id) throw requestResultGone();
  const [{ total }] = await db
    .select({ total: sql<string>`coalesce(sum(${invoicePayments.amount}), 0)` })
    .from(invoicePayments)
    .where(and(eq(invoicePayments.invoiceId, invoiceId), eq(invoicePayments.companyId, companyId)));
  return {
    payment: markPaymentReversals([payment])[0],
    totalPaid: Number(total),
    status: invoice.status,
  };
}

/** A bill payment of this bill that was not voided. */
export async function billPaymentReplay(billId: string, companyId: string, paymentId: string) {
  const { rows } = await pool.query(
    `SELECT p.* FROM bill_payments p JOIN vendor_bills b ON b.id = p.bill_id
      WHERE p.id = $1 AND p.bill_id = $2 AND b.company_id = $3`,
    [paymentId, billId, companyId]
  );
  const payment = rows[0];
  if (!payment || payment.status === "voided" || payment.kind === "reversal") {
    throw requestResultGone();
  }
  const bill = (
    await pool.query(
      `SELECT status, total_amount FROM vendor_bills WHERE id = $1 AND company_id = $2`,
      [billId, companyId]
    )
  ).rows[0];
  const paid = (
    await pool.query(
      `SELECT COALESCE(SUM(ROUND(p.amount * 100)), 0)::bigint AS n
         FROM bill_payments p JOIN vendor_bills b ON b.id = p.bill_id
        WHERE p.bill_id = $1 AND b.company_id = $2`,
      [billId, companyId]
    )
  ).rows[0];
  const entry = (
    await pool.query(
      `SELECT id FROM journal_entries WHERE company_id = $1 AND source_id = $2 AND source = 'bill_payment' LIMIT 1`,
      [companyId, paymentId]
    )
  ).rows[0];
  const paidFils = Number(paid?.n ?? 0);
  return {
    payment,
    billStatus: bill?.status as string,
    amountPaid: Number(fromFils(paidFils)),
    remaining: Number(fromFils(toFils(bill?.total_amount ?? 0, { rounding: "halfUp" }) - paidFils)),
    journalEntryId: (entry?.id as string | undefined) ?? null,
    fxDifference: Number(payment.fx_difference ?? 0),
  };
}

/** A stock movement of this company that was not reversed. */
export async function liveStockMovement(companyId: string, productId: string, movementId: string) {
  const [movement] = await db
    .select()
    .from(inventoryMovements)
    .where(
      and(
        eq(inventoryMovements.id, movementId),
        eq(inventoryMovements.companyId, companyId),
        eq(inventoryMovements.productId, productId)
      )
    );
  if (!movement || movement.reversedByMovementId) throw requestResultGone();
  const { rows } = await pool.query(
    `SELECT current_stock FROM products WHERE id = $1 AND company_id = $2`,
    [productId, companyId]
  );
  return { movement, newStock: Number(rows[0]?.current_stock ?? 0) };
}
