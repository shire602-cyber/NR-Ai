import { describe, expect, it } from "vitest";
import { missingBuyerFields } from "@shared/tax-invoice-buyer-fields";

const full = {
  vatAmount: 5,
  customerName: "Acme LLC",
  customerAddress: "Sheikh Zayed Road, Dubai",
  customerTrn: "100123456700003",
};

describe("missingBuyerFields (T-512)", () => {
  it("flags a missing address when VAT is charged", () => {
    expect(missingBuyerFields({ ...full, customerAddress: "  " })).toEqual(["address"]);
  });
  it("flags a missing TRN when VAT is charged", () => {
    expect(missingBuyerFields({ ...full, customerTrn: "" })).toEqual(["trn"]);
  });
  it("lists every missing field in order", () => {
    expect(missingBuyerFields({ vatAmount: 5 })).toEqual(["name", "address", "trn"]);
  });
  it("returns nothing for a complete buyer", () => {
    expect(missingBuyerFields(full)).toEqual([]);
  });
  it("returns nothing when VAT is zero (simplified B2C is legal)", () => {
    expect(missingBuyerFields({ vatAmount: 0 })).toEqual([]);
  });
});
