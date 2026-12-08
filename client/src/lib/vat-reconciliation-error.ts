import { ApiError } from "@/lib/queryClient";

export const VAT_RECONCILIATION_DIFFERENCE_CODE = "VAT_RECONCILIATION_DIFFERENCE";

/**
 * True when the server refused a VAT filing step because the return does not agree with the VAT
 * control accounts. Keys on the error code, never the message: queryClient localizes messages.
 */
export function isVatReconciliationDifference(err: unknown): boolean {
  return err instanceof ApiError && err.body?.code === VAT_RECONCILIATION_DIFFERENCE_CODE;
}
