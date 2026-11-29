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
