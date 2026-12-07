/**
 * Resolve the VAT amount for a bulk-OCR result. The model's JSON is untrusted: an explicit
 * reported amount (including 0 or "0", a zero-rated or exempt supply) is kept. Only a missing
 * or unparseable amount (null, undefined, empty string, non-numeric) falls back to
 * subtotal x vatPercent. Never infer a rate over a reported zero.
 */
export function resolveBulkOcrVatAmount(
  reportedVatAmount: unknown,
  subtotal: number,
  vatPercent: number
): number {
  const absent =
    reportedVatAmount === null ||
    reportedVatAmount === undefined ||
    (typeof reportedVatAmount === "string" && reportedVatAmount.trim() === "");
  if (!absent) {
    const parsed = parseFloat(String(reportedVatAmount));
    if (Number.isFinite(parsed)) return parsed;
  }
  return parseFloat(((subtotal * vatPercent) / 100).toFixed(2));
}
