/**
 * T-646: idempotent invoice payments (public API `Idempotency-Key`).
 *
 * No schema change: the key is kept on the receipt row itself, in `invoice_payments.notes` as
 * `idempotency-key:<key>` (the public API never sets notes otherwise). The lookup is scoped to
 * company + invoice, and the authoritative check runs in `storage.recordInvoicePayment` under the
 * invoice row lock, so two concurrent requests with one key cannot both insert.
 *
 * T-722: the receipt row does not outlive a same-day void (the row is deleted). So the key is also
 * remembered in a claim row in `usage_counters` (reserved period `idem`, the same no-schema pattern as the invoice quota
 * claims), written in the same transaction as the payment. A repeat whose receipt row is gone but
 * whose claim remains is refused (409), never recorded a second time.
 *
 * T-757: the payment-account repair carries the key onto the re-recorded receipt, so a retry after
 * a repair replays the moved receipt (the 72-hour claim is only the fallback for a voided one).
 * The claim window applies to a voided or moved receipt that has no keyed row left to replay.
 */
import { createHash } from "node:crypto";
import { and, desc, eq, notInArray, sql } from "drizzle-orm";
import { toFils } from "@shared/money";
import { invoicePayments, invoices, type Invoice, type InvoicePayment } from "@shared/schema";
import type { db } from "../db";
import { DomainError } from "../errors";
import { PAYMENT_REVERSAL_METHOD } from "../reporting/settlement";
import { isMispostedPaymentAccount } from "./payment-account-misposting";
import { markPaymentReversals, type MarkedPayment } from "./payment-reversal-markers";

type Queryable = typeof db;

const NOTES_PREFIX = "idempotency-key:";

export const idempotencyNotes = (key: string): string => `${NOTES_PREFIX}${key}`;

/** The key held in a receipt's notes, or null (T-757: the payment-account repair carries it). */
export const keyOfIdempotencyNotes = (notes: string | null | undefined): string | null =>
  notes && notes.startsWith(NOTES_PREFIX) && notes.length > NOTES_PREFIX.length
    ? notes.slice(NOTES_PREFIX.length)
    : null;

const CLAIM_PERIOD = "idem";
const CLAIM_PREFIX = "idem:pay:";
const CLAIM_TTL_HOURS = 72;
const claimDigest = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 32);
const claimMetric = (invoiceId: string, key: string) =>
  `${CLAIM_PREFIX}${invoiceId}:${claimDigest(key)}`;

/** Remember that `key` recorded a payment on `invoiceId` (call in the payment's transaction). */
export async function recordPaymentIdempotencyClaim(
  exec: Queryable,
  companyId: string,
  invoiceId: string,
  key: string
): Promise<void> {
  await exec.execute(sql`
    INSERT INTO usage_counters (company_id, period, metric, count, updated_at)
         VALUES (${companyId}, ${CLAIM_PERIOD}, ${claimMetric(invoiceId, key)}, 1, now())
    ON CONFLICT (company_id, period, metric) DO UPDATE SET updated_at = now()`);
  // Expired claims are pruned here so the reserved period cannot grow without bound.
  await exec.execute(sql`
    DELETE FROM usage_counters
     WHERE company_id = ${companyId} AND period = ${CLAIM_PERIOD}
       AND updated_at < now() - make_interval(hours => ${CLAIM_TTL_HOURS})`);
}

async function hasPaymentClaim(
  exec: Queryable,
  companyId: string,
  invoiceId: string,
  key: string
): Promise<boolean> {
  const { rows } = await exec.execute<{ metric: string }>(sql`
    SELECT metric FROM usage_counters
     WHERE company_id = ${companyId} AND period = ${CLAIM_PERIOD}
       AND metric = ${claimMetric(invoiceId, key)}
       AND updated_at >= now() - make_interval(hours => ${CLAIM_TTL_HOURS})
     LIMIT 1`);
  return rows.length > 0;
}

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

/**
 * T-757: evidence that the repair moved this receipt off the account the retry names: the stored
 * receipt's journal memo carries the repair's "Reclass:" reason, or a reversed payment journal for
 * this invoice has a line on the named account. Without it a different account is a different
 * request (409), whatever kind of account it is.
 */
async function repairMovedReceipt(
  exec: Queryable,
  input: { companyId: string; invoiceId: string; paymentAccountId: string },
  payment: InvoicePayment
): Promise<boolean> {
  if (payment.journalEntryId) {
    const { rows } = await exec.execute<{ ok: number }>(sql`
      SELECT 1 AS ok FROM journal_entries
       WHERE id = ${payment.journalEntryId} AND company_id = ${input.companyId}
         AND memo LIKE '%Reclass: payment posted to %'
       LIMIT 1`);
    if (rows.length > 0) return true;
  }
  const { rows } = await exec.execute<{ ok: number }>(sql`
    SELECT 1 AS ok FROM journal_entries je
      JOIN journal_lines jl ON jl.entry_id = je.id
     WHERE je.company_id = ${input.companyId} AND je.source = 'payment'
       AND je.source_id = ${input.invoiceId} AND je.reversed_by_entry_id IS NOT NULL
       AND jl.account_id = ${input.paymentAccountId}
     LIMIT 1`);
  return rows.length > 0;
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
  const keyed = await exec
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
    .orderBy(desc(invoicePayments.createdAt))
    .limit(10);
  // T-757: a repair after a cross-day void leaves the voided original and the live re-recorded
  // receipt under one key: replay the live one.
  let payment: InvoicePayment | undefined = keyed[0];
  if (keyed.length > 1) {
    const { rows } = await exec.execute<{ reference: string }>(sql`
      SELECT reference FROM invoice_payments
       WHERE company_id = ${input.companyId} AND invoice_id = ${input.invoiceId}
         AND method = ${PAYMENT_REVERSAL_METHOD}`);
    const voided = new Set(rows.map((r) => r.reference));
    payment = keyed.find((k) => !voided.has(k.id)) ?? keyed[0];
  }
  if (!payment) {
    // T-722: the receipt is gone (voided same day, or re-recorded by a repair) but the key was
    // used: refuse rather than post a second payment.
    if (await hasPaymentClaim(exec, input.companyId, input.invoiceId, input.idempotencyKey)) {
      throw new DomainError(
        "IDEMPOTENCY_KEY_VOIDED",
        409,
        undefined,
        "The payment recorded with this Idempotency-Key is no longer retrievable under it (voided or moved). Check the invoice's payments before recording again."
      );
    }
    return null;
  }
  if (
    toFils(Number(payment.amount), { rounding: "halfUp" }) !==
      toFils(Number(input.amount), { rounding: "halfUp" }) ||
    (payment.paymentAccountId !== input.paymentAccountId &&
      // T-757: the repair moved the receipt off a wrong account; the retry names the old one.
      !(
        payment.paymentAccountId &&
        !(await isMispostedPaymentAccount(exec, input.companyId, payment.paymentAccountId)) &&
        (await isMispostedPaymentAccount(exec, input.companyId, input.paymentAccountId)) &&
        (await repairMovedReceipt(exec, input, payment))
      ))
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
