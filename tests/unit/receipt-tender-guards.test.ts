import { describe, expect, it } from "vitest";
import {
  tenderAboveNetTotalWithoutChangeFils,
  tenderFittingVatFils,
} from "../../shared/receipt-tender";

describe("tenderFittingVatFils (VAT x 21 split-tender rule)", () => {
  it("needs a positive VAT", () => {
    expect(tenderFittingVatFils(0, [5000])).toBeNull();
  });
  it("accepts one figure within rounding of VAT x 21", () => {
    expect(tenderFittingVatFils(238, [5000, 5500])).toBe(5000);
  });
  it("falls back when the nearest figure is outside rounding", () => {
    expect(tenderFittingVatFils(240, [5000, 5500])).toBeNull();
  });
  it("falls back when two figures fit", () => {
    expect(tenderFittingVatFils(238, [5000, 5005])).toBeNull();
  });
});

describe("tenderAboveNetTotalWithoutChangeFils", () => {
  it("flags cash above the Net Total with no Change line", () => {
    expect(tenderAboveNetTotalWithoutChangeFils(["Net Total 47.50", "Cash 50.00"], 4750)).toBe(
      true
    );
  });
  it("does not flag when a Change line is printed or the tender equals the total", () => {
    expect(
      tenderAboveNetTotalWithoutChangeFils(["Net Total 47.50", "Cash 50.00", "Change 2.50"], 4750)
    ).toBe(false);
    expect(tenderAboveNetTotalWithoutChangeFils(["Net Total 47.50", "Cash 47.50"], 4750)).toBe(
      false
    );
  });
});
