/**
 * T-471b: the counterparty of a fixed-asset transaction, captured when the transaction happens.
 *
 * The FTA Audit File reads `fixed_assets.buyer_trn` / `supplier_trn` / `supplier_name` only. They
 * are copied here, once, from the contact or vendor (or from a typed value) and are never looked
 * up again, so editing, renaming or deleting the contact or vendor later cannot change a filed FAF.
 * A contact or vendor of another tenant is a 404, the same answer as "does not exist".
 */
import { DomainError } from "../../errors";
import { scopedGet } from "../../tenancy";
import { customerContacts, vendors } from "../../../shared/schema";
import type { LedgerTx } from "../../ledger/types";

const blankToNull = (v: string | null | undefined): string | null => {
  const t = (v ?? "").trim();
  return t === "" ? null : t;
};

export interface BuyerSnapshot {
  buyerContactId: string | null;
  buyerName: string | null;
  buyerTrn: string | null;
}

/** Buyer of a cash disposal. A typed TRN wins over the contact's. */
export async function resolveBuyerSnapshot(
  tx: LedgerTx,
  companyId: string,
  input: { buyerContactId?: string | null; buyerName?: string | null; buyerTrn?: string | null }
): Promise<BuyerSnapshot> {
  let contactName: string | null = null;
  let contactTrn: string | null = null;
  if (input.buyerContactId) {
    const contact = await scopedGet(customerContacts, companyId, input.buyerContactId, tx);
    if (!contact) throw new DomainError("CONTACT_NOT_FOUND", 404, { id: input.buyerContactId });
    contactName = blankToNull(contact.name);
    contactTrn = blankToNull(contact.trnNumber);
  }
  return {
    buyerContactId: input.buyerContactId ?? null,
    buyerName: blankToNull(input.buyerName) ?? contactName,
    buyerTrn: blankToNull(input.buyerTrn) ?? contactTrn,
  };
}

export interface SupplierSnapshot {
  supplierVendorId: string | null;
  supplierName: string | null;
  supplierTrn: string | null;
}

/** Supplier of a paid acquisition. A typed name or TRN wins over the vendor's. */
export async function resolveSupplierSnapshot(
  tx: LedgerTx,
  companyId: string,
  input: { vendorId?: string | null; supplierName?: string | null; supplierTrn?: string | null }
): Promise<SupplierSnapshot> {
  let vendorName: string | null = null;
  let vendorTrn: string | null = null;
  if (input.vendorId) {
    const vendor = await scopedGet(vendors, companyId, input.vendorId, tx);
    if (!vendor) throw new DomainError("VENDOR_NOT_FOUND", 404, { id: input.vendorId });
    vendorName = blankToNull(vendor.name);
    vendorTrn = blankToNull(vendor.trn);
  }
  return {
    supplierVendorId: input.vendorId ?? null,
    supplierName: blankToNull(input.supplierName) ?? vendorName,
    supplierTrn: blankToNull(input.supplierTrn) ?? vendorTrn,
  };
}

const sameText = (a: string | null | undefined, b: string | null | undefined): boolean =>
  (blankToNull(a) ?? "").toLowerCase() === (blankToNull(b) ?? "").toLowerCase();

/**
 * T-471b: what `/capitalize` stores when the asset already holds a supplier snapshot from create.
 * A snapshot always describes one supplier, so name, id and TRN are never mixed across suppliers:
 * - a vendorId that differs from the stored one (or none stored) replaces all three columns;
 * - a typed name that differs from the stored one, with no vendorId, is a different
 *   supplier: the vendor id is cleared and the TRN is the typed one (or none);
 *   "differs from the stored one" includes "no name stored": a stored TRN with no stored name
 *   or vendor is dropped too, unless the body also sends supplierTrn (the capitalize dialog never
 *   shows the stored TRN, so pairing it with a typed name would be a silent, frozen pairing).
 *   A name that matches the stored one ignoring case and leading/trailing spaces is the same supplier: the TRN is
 *   kept and the typed (trimmed) wording is stored;
 * - otherwise (same vendor, same name, or only a TRN) each column falls back to the stored value.
 */
export function mergeSupplierSnapshot(
  stored: SupplierSnapshot,
  input: { vendorId?: string | null; supplierName?: string | null; supplierTrn?: string | null },
  resolved: SupplierSnapshot
): SupplierSnapshot {
  if (input.vendorId && input.vendorId !== stored.supplierVendorId) return resolved;
  if (
    !input.vendorId &&
    blankToNull(input.supplierName) &&
    !sameText(input.supplierName, stored.supplierName)
  ) {
    return {
      supplierVendorId: null,
      supplierName: resolved.supplierName,
      supplierTrn: resolved.supplierTrn,
    };
  }
  return {
    supplierVendorId: resolved.supplierVendorId ?? stored.supplierVendorId,
    supplierName: resolved.supplierName ?? stored.supplierName,
    supplierTrn: resolved.supplierTrn ?? stored.supplierTrn,
  };
}
