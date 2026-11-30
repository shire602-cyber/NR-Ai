/**
 * Base-currency amount of a receipt (amount plus VAT at one rate, per-leg half-up rounding in
 * fils). Pure and shared by the receipt routes and firm bulk OCR; it is a document amount, not a
 * VAT payable figure.
 */
import { filsToNumber, mulRate, sumFils, toFils } from "./money";
import type { ReceiptLineInput } from "./validators/receipts";

/** Estimate the payment credit using the same per-leg rounding as receipt posting. */
export function baseCurrencyAmountOf(
  amount: number,
  vat: number,
  rate: number,
  lines?: ReceiptLineInput[] | null,
  reverseCharge = false
): number {
  const items = lines?.length ? lines : [{ amount, vatAmount: vat }];
  return filsToNumber(
    sumFils(
      items.flatMap((line) => [
        mulRate(toFils(line.amount), rate),
        reverseCharge ? 0 : mulRate(toFils(line.vatAmount ?? 0), rate),
      ])
    )
  );
}
