/**
 * T-2013: the counterparty of a fixed-asset transaction as the client holds and sends it.
 * Supplier (create-paid, capitalize) is a picked vendor or a typed name plus TRN; buyer TRN is
 * typed on a cash disposal only. The server copies these into the asset once (T-471b).
 */
import { UAE_TRN_MESSAGE_PREFIX, uaeTrnFieldMessage, validateUaeTrn } from "@shared/uae-trn";

export interface SupplierState {
  vendorId: string | null;
  name: string;
  trn: string;
  /** True when the TRN came from the picked vendor (shown read-only). */
  trnFromVendor: boolean;
}

export const EMPTY_SUPPLIER: SupplierState = {
  vendorId: null,
  name: "",
  trn: "",
  trnFromVendor: false,
};

/** Picking a vendor fills name and TRN; a vendor without a TRN leaves the TRN typeable. */
export function pickSupplier(vendor: {
  id: string;
  name: string;
  trn?: string | null;
}): SupplierState {
  const trn = (vendor.trn ?? "").trim();
  return { vendorId: vendor.id, name: vendor.name, trn, trnFromVendor: trn !== "" };
}

/** Typing a name that differs from the picked vendor's clears the vendor and its TRN. */
export function typeSupplierName(prev: SupplierState, name: string): SupplierState {
  if (!prev.vendorId) return { ...prev, name };
  return { vendorId: null, name, trn: prev.trnFromVendor ? "" : prev.trn, trnFromVendor: false };
}

/** Catalog key of the error for a typed TRN, or null when blank or valid. */
export function counterpartyTrnError(raw: string): string | null {
  if (raw.trim() === "") return null;
  if (validateUaeTrn(raw).valid) return null;
  return uaeTrnFieldMessage(raw) === UAE_TRN_MESSAGE_PREFIX
    ? "forms.errors.uaeTrnPrefix100"
    : "forms.errors.uaeTrn15Digits";
}

/** True when the supplier section has no value that the server would refuse. */
export const supplierIsValid = (s: SupplierState): boolean =>
  s.trnFromVendor || counterpartyTrnError(s.trn) === null;

/**
 * Body fields for create-paid and /capitalize. A picked vendor sends only its id (the server
 * copies the vendor's name and TRN), plus a typed TRN when the vendor has none.
 */
export function supplierPayload(s: SupplierState): Record<string, string> {
  const out: Record<string, string> = {};
  const name = s.name.trim();
  const trn = s.trn.trim();
  if (s.vendorId) {
    out.vendorId = s.vendorId;
    if (!s.trnFromVendor && trn) out.supplierTrn = trn;
    return out;
  }
  if (name) out.supplierName = name;
  if (trn) out.supplierTrn = trn;
  return out;
}

/** buyerTrn for a disposal: only a cash sale carries it (a credit sale is refused with 400). */
export function buyerTrnPayload(onCredit: boolean, raw: string | null | undefined) {
  const trn = (raw ?? "").trim();
  return !onCredit && trn ? { buyerTrn: trn } : {};
}
