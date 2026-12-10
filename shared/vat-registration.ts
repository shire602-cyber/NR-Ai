/**
 * E3 (J2-r3 / J3-r3): one rule for "is this company VAT registered". A company that told us it
 * is not registered (onboarding "VAT: No", settings "Non-registered") charges no VAT, cannot
 * recover input VAT (supplier VAT is part of the cost) and files no VAT return. Every other
 * company keeps the registered behaviour (its TRN is checked where a return is generated).
 */
export const NON_REGISTERED_TYPE = "Non-registered";

export interface VatRegistrationFacts {
  taxRegistrationType?: string | null;
  trnVatNumber?: string | null;
}

export function isVatRegistered(company: VatRegistrationFacts | null | undefined): boolean {
  if (!company) return true;
  const type = (company.taxRegistrationType ?? "").trim().toLowerCase();
  return type !== NON_REGISTERED_TYPE.toLowerCase();
}

export const VAT_REGISTRATION_DATE_REQUIRED = "VAT_REGISTRATION_DATE_REQUIRED";

export const VAT_REGISTRATION_DATE_REQUIRED_MESSAGE =
  "Enter the VAT registration date when a company changes from not registered to registered.";

/**
 * T-1093: whether a company update is the CHANGE from not registered to registered with no
 * registration date to go with it. Uses isVatRegistered for both sides (no second rule); the
 * date is the patch's when it carries one (null clears it), else the stored one. A company that
 * is already registered without a date is never affected: only the change is refused.
 */
export function vatRegistrationDateMissing(
  current: VatRegistrationFacts & { taxRegistrationDate?: Date | string | null },
  patch: VatRegistrationFacts & { taxRegistrationDate?: Date | string | null }
): boolean {
  if (patch.taxRegistrationType === undefined) return false;
  if (isVatRegistered(current)) return false;
  if (!isVatRegistered({ ...current, taxRegistrationType: patch.taxRegistrationType })) {
    return false;
  }
  const date =
    patch.taxRegistrationDate !== undefined
      ? patch.taxRegistrationDate
      : current.taxRegistrationDate;
  return !date;
}

/** T-1093: a blank registration date is left out of an edit, so it never clears a stored date. */
export function withoutBlankRegistrationDate<T extends { taxRegistrationDate?: unknown }>(
  data: T
): T {
  if (data.taxRegistrationDate !== "" && data.taxRegistrationDate !== null) return data;
  const { taxRegistrationDate: _blank, ...rest } = data;
  return rest as T;
}
