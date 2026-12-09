/**
 * T-512: a full tax invoice that charges VAT should show the buyer's name, address and TRN.
 * A simplified (B2C) invoice without them is legal, so this is only ever a warning, never a
 * blocking rule. Pure and client-safe (no schema imports).
 */
export type BuyerField = "name" | "address" | "trn";

export interface BuyerFieldsInput {
  vatAmount: number;
  customerName?: string | null;
  customerAddress?: string | null;
  customerTrn?: string | null;
}

const blank = (v: string | null | undefined) => !(v ?? "").trim();

/** The buyer fields missing on an invoice that charges VAT; [] when VAT is zero. */
export function missingBuyerFields(input: BuyerFieldsInput): BuyerField[] {
  if (!(input.vatAmount > 0)) return [];
  const out: BuyerField[] = [];
  if (blank(input.customerName)) out.push("name");
  if (blank(input.customerAddress)) out.push("address");
  if (blank(input.customerTrn)) out.push("trn");
  return out;
}
