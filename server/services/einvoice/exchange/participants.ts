/**
 * A2: Peppol participant identifiers on an exchanged document.
 *
 * A participant id is `scheme:value`. The scheme is a four digit Peppol code list value; the UAE
 * TIN scheme (0235) carries exactly the 10 digit TIN (docs/einvoicing-acube.md, "Supplier endpoint
 * scheme"). A document whose sender or buyer fails this is refused before anything is stored.
 */
import { PEPPOL_SCHEME_UAE_TIN } from "../pint-ae-codes";

export interface ParticipantCheck {
  valid: boolean;
  reason?: "missing" | "bad_scheme" | "bad_value" | "bad_tin";
}

export function checkParticipantId(
  scheme: string | null | undefined,
  value: string | null | undefined
): ParticipantCheck {
  const s = scheme?.trim() ?? "";
  const v = value?.trim() ?? "";
  if (!s || !v) return { valid: false, reason: "missing" };
  if (!/^\d{4}$/.test(s)) return { valid: false, reason: "bad_scheme" };
  if (v.length > 100 || /\s/.test(v)) return { valid: false, reason: "bad_value" };
  if (s === PEPPOL_SCHEME_UAE_TIN && !/^\d{10}$/.test(v))
    return { valid: false, reason: "bad_tin" };
  return { valid: true };
}

export type SupplierParticipantFlag =
  | "supplier_endpoint_missing"
  | "supplier_endpoint_trn_form"
  | "supplier_endpoint_unrecognised";

export interface SupplierParticipantVerdict {
  outcome: "ok" | "flag" | "refuse";
  flag?: SupplierParticipantFlag;
}

/**
 * The supplier's endpoint on a received document. A buyer is checked strictly because it has to
 * be us; the supplier is the other side and older senders omit the endpoint or put a 15 digit TRN
 * under scheme 0235. Missing, or a TRN-equivalent form, is accepted and flagged for the tenant.
 * A present endpoint in no recognised form is refused only when it clearly names another party:
 * a malformed value that is itself a 10 or 15 digit tax id different from the supplier's own.
 */
export function classifySupplierParticipant(
  scheme: string | null | undefined,
  value: string | null | undefined,
  supplierTrn: string | null | undefined
): SupplierParticipantVerdict {
  const s = scheme?.trim() ?? "";
  const v = value?.trim() ?? "";
  if (!s && !v) return { outcome: "flag", flag: "supplier_endpoint_missing" };
  if (checkParticipantId(s, v).valid) return { outcome: "ok" };
  const trn = /^\d{15}$/.test(supplierTrn?.trim() ?? "") ? supplierTrn!.trim() : null;
  const taxIdShaped = /^(\d{10}|\d{15})$/.test(v);
  if (s === PEPPOL_SCHEME_UAE_TIN && /^\d{15}$/.test(v)) {
    return { outcome: "flag", flag: "supplier_endpoint_trn_form" };
  }
  if (taxIdShaped && trn && v.slice(0, 10) === trn.slice(0, 10)) {
    return { outcome: "flag", flag: "supplier_endpoint_trn_form" };
  }
  if (taxIdShaped && trn) return { outcome: "refuse" };
  return { outcome: "flag", flag: "supplier_endpoint_unrecognised" };
}
