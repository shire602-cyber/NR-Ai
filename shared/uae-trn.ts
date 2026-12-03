/**
 * The one UAE TRN rule (T-308), free of zod, drizzle and server code so the client may import it.
 * A TRN is 15 digits starting with 100. Spaces, hyphens and Arabic-Indic digits are folded first.
 * This is a FORMAT check only: no FTA lookup is integrated.
 */
import { normalizeForLabelMatching } from "./arabic-text";

export const UAE_TRN_MESSAGE_PREFIX = "TRN must start with 100";
export const UAE_TRN_MESSAGE_LENGTH = "TRN must be exactly 15 digits";

export function validateUaeTrn(raw: string | null | undefined): {
  valid: boolean;
  trn: string | null;
  issue: string | null;
} {
  if (!raw) return { valid: false, trn: null, issue: null };
  const digits = normalizeForLabelMatching(String(raw)).replace(/[\s-]/g, "");
  if (!/^\d+$/.test(digits)) return { valid: false, trn: null, issue: "TRN must be numeric" };
  if (digits.length !== 15) {
    return { valid: false, trn: null, issue: `TRN must be 15 digits (got ${digits.length})` };
  }
  if (!digits.startsWith("100")) {
    return { valid: false, trn: null, issue: UAE_TRN_MESSAGE_PREFIX };
  }
  return { valid: true, trn: digits, issue: null };
}

/** True when `raw` is a well-formed UAE TRN (15 digits, starts with 100). */
export function isValidUaeTrn(raw: string | null | undefined): boolean {
  return validateUaeTrn(raw).valid;
}

/**
 * Field message for a refused TRN. Only two fixed texts, so each has an en/ar catalog entry
 * (serverErrors.issue.trn_must_start_with_100 / trn_must_be_exactly_15_digits).
 */
export function uaeTrnFieldMessage(raw: string): string {
  const v = validateUaeTrn(raw);
  return v.issue === UAE_TRN_MESSAGE_PREFIX ? UAE_TRN_MESSAGE_PREFIX : UAE_TRN_MESSAGE_LENGTH;
}

/**
 * Digits of a TRN with spaces and hyphens stripped and Arabic-Indic digits folded ("" when empty).
 * Consumer-side checks (VAT engine, e-invoice reporting) build on this so they are never
 * narrower than what supplier entry points and e-invoice generation accept.
 */
export function normaliseTrnDigits(raw: string | null | undefined): string {
  if (!raw) return "";
  return normalizeForLabelMatching(String(raw)).replace(/[\s-]/g, "");
}

/** Consumer-side check: exactly 15 digits after normalising (no 100-prefix requirement). */
export function isFifteenDigitTrn(raw: string | null | undefined): boolean {
  return /^\d{15}$/.test(normaliseTrnDigits(raw));
}
