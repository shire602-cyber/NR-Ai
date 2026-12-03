// T-406: helpers for the corporate-tax non-AED base currency refusal.
import { ApiError } from "./queryClient";

export const CT_NOT_AED_CODE = "CT_FUNCTIONAL_CURRENCY_NOT_AED";

/** True when the company's base currency is known and is not AED. */
export function isNonAedBase(
  company: { baseCurrency?: string | null } | null | undefined
): boolean {
  const base = typeof company?.baseCurrency === "string" ? company.baseCurrency.trim() : "";
  return base !== "" && base.toUpperCase() !== "AED";
}

/** True when a failed request was the server's non-AED refusal. */
export function isCtNotAedError(error: unknown): boolean {
  return error instanceof ApiError && error.body?.code === CT_NOT_AED_CODE;
}
