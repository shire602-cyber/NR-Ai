/**
 * T-646: idempotent invoice payments (public API `Idempotency-Key`).
 *
 * No schema change: the key is kept on the receipt row itself, in `invoice_payments.notes` as
 * `idempotency-key:<key>` (the public API never sets notes otherwise). The lookup is scoped to
 * company + invoice, and the authoritative check runs in `storage.recordInvoicePayment` under the
 * invoice row lock, so two concurrent requests with one key cannot both insert.
 */
import { and, eq, notInArray, sql } from "drizzle-orm";
import { toFils } from "@shared/money";
import { invoicePayments, invoices, type Invoice, type InvoicePayment } from "@shared/schema";
import type { db } from "../db";
import { DomainError } from "../errors";
import { PAYMENT_REVERSAL_METHOD } from "../reporting/settlement";
import { markPaymentReversals, type MarkedPayment } from "./payment-reversal-markers";

type Queryable = typeof db;

const NOTES_PREFIX = "idempotency-key:";

export const idempotencyNotes = (key: string): string => `${NOTES_PREFIX}${key}`;

/** Rows of these methods are system entries, never a keyed receipt (their notes hold free text). */
const NON_RECEIPT_METHODS = [PAYMENT_REVERSAL_METHOD, "write_off", "write_off_reinstatement"];

/** User-entered notes may not use the key prefix: it would collide with a keyed receipt. */
export function assertNotesNotKeyShaped(notes: string | null | undefined): void {
  if (notes && notes.trimStart().toLowerCase().startsWith(NOTES_PREFIX)) {
    throw new DomainError(
      "INVALID_PAYMENT_NOTES",
      422,
      undefined,
      `Payment notes cannot start with "${NOTES_PREFIX}".`
    );
  }
}

export interface IdempotentPaymentResult {
  payment: MarkedPayment<InvoicePayment>;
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
        eq(invoicePayments.notes, idempotencyNotes(input.idempotencyKey)),
        notInArray(invoicePayments.method, NON_RECEIPT_METHODS)
      )
    )
    .limit(1);
  if (!payment) return null;
  if (
    toFils(Number(payment.amount), { rounding: "halfUp" }) !==
      toFils(Number(input.amount), { rounding: "halfUp" }) ||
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
  // A receipt voided on another day is kept with a reversal row: show that, as the GET does.
  const [reversal] = await exec
    .select({ id: invoicePayments.id })
    .from(invoicePayments)
    .where(
      and(
        eq(invoicePayments.companyId, input.companyId),
        eq(invoicePayments.invoiceId, input.invoiceId),
        eq(invoicePayments.method, PAYMENT_REVERSAL_METHOD),
        eq(invoicePayments.reference, payment.id)
      )
    )
    .limit(1);
  const [marked] = markPaymentReversals([payment], new Set(reversal ? [payment.id] : []));
  return {
    payment: marked,
    invoice: invoice as Invoice,
    journalEntryId: payment.journalEntryId as string,
    totalPaid: Number(total),
  };
}
