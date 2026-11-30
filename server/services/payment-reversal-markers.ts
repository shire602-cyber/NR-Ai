/**
 * T-124: read-side markers for voided invoice payments (T-122). A payment voided on another day
 * than its own is kept and offset by a negative `payment_reversal` row whose `reference` is the
 * payment's id. API readers get two additive fields, derived without any stored column:
 *   - `voided: true` on the kept original (only present when true), and
 *   - `reversesPaymentId` on the reversal row (the original's id).
 * Amounts are untouched, so sums over the rows still net to the live total.
 */
import { PAYMENT_REVERSAL_METHOD } from "../reporting/settlement";

export interface PaymentRowLike {
  id: string;
  method: string;
  reference: string | null;
}

export type MarkedPayment<T> = T & { voided?: true; reversesPaymentId?: string };

/** `voidedIds`: ids of originals that have a reversal row (it may sit outside `rows`). */
export function markPaymentReversals<T extends PaymentRowLike>(
  rows: readonly T[],
  voidedIds: ReadonlySet<string> = new Set()
): MarkedPayment<T>[] {
  const voided = new Set(voidedIds);
  for (const r of rows) {
    if (r.method === PAYMENT_REVERSAL_METHOD && r.reference) voided.add(r.reference);
  }
  return rows.map((r) => {
    if (r.method === PAYMENT_REVERSAL_METHOD && r.reference) {
      return { ...r, reversesPaymentId: r.reference };
    }
    return voided.has(r.id) ? { ...r, voided: true as const } : r;
  });
}
