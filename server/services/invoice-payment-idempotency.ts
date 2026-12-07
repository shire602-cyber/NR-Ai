/**
 * T-646: idempotent invoice payments (public API `Idempotency-Key`).
 *
 * No schema change: the key is kept on the receipt row itself, in `invoice_payments.notes` as
 * `idempotency-key:<key>` (the public API never sets notes otherwise). The lookup is scoped to
 * company + invoice, and the authoritative check runs in `storage.recordInvoicePayment` under the
 * invoice row lock, so two concurrent requests with one key cannot both insert.
 */
import { and, eq, sql } from "drizzle-orm";
import { invoicePayments, invoices, type Invoice, type InvoicePayment } from "@shared/schema";
import type { db } from "../db";
import { DomainError } from "../errors";

type Queryable = typeof db;

const NOTES_PREFIX = "idempotency-key:";

export const idempotencyNotes = (key: string): string => `${NOTES_PREFIX}${key}`;

export interface IdempotentPaymentResult {
  payment: InvoicePayment;
  invoice: Invoice;
  journalEntryId: string;
  totalPaid: number;
}

/**
 * The receipt already recorded for this key on this invoice, as the original response shape, or
 * null. A key reused with a different amount or account is a client bug: 409, not a replay.
 */
export async function findKeyedPayment(
  exec: Queryable,
  input: {
    companyId: string;
    invoiceId: string;
    idempotencyKey: string;
    amount: number;
    paymentAccountId: string;
  }
): Promise<IdempotentPaymentResult | null> {
  const [payment] = await exec
    .select()
    .from(invoicePayments)
    .where(
      and(
        eq(invoicePayments.companyId, input.companyId),
        eq(invoicePayments.invoiceId, input.invoiceId),
        eq(invoicePayments.notes, idempotencyNotes(input.idempotencyKey))
      )
    )
    .limit(1);
  if (!payment) return null;
  if (
    Math.round(Number(payment.amount) * 100) !== Math.round(Number(input.amount) * 100) ||
    payment.paymentAccountId !== input.paymentAccountId
  ) {
    throw new DomainError(
      "IDEMPOTENCY_KEY_REUSED",
      409,
      undefined,
      "This Idempotency-Key was already used for a different payment."
    );
  }
  const [invoice] = await exec
    .select()
    .from(invoices)
    .where(and(eq(invoices.id, input.invoiceId), eq(invoices.companyId, input.companyId)));
  const [{ total }] = await exec
    .select({ total: sql<string>`coalesce(sum(${invoicePayments.amount}), 0)` })
    .from(invoicePayments)
    .where(eq(invoicePayments.invoiceId, input.invoiceId));
  return {
    payment,
    invoice: invoice as Invoice,
    journalEntryId: payment.journalEntryId as string,
    totalPaid: Number(total),
  };
}
