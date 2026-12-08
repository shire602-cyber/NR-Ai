import { describe, expect, it } from "vitest";
import { resolveBulkOcrVatAmount } from "../../server/services/firm/bulk-ocr-vat";

describe("T-636 bulk OCR VAT amount", () => {
  it("keeps an explicit zero (number and string)", () => {
    expect(resolveBulkOcrVatAmount(0, 100, 5)).toBe(0);
    expect(resolveBulkOcrVatAmount("0", 100, 5)).toBe(0);
    expect(resolveBulkOcrVatAmount("0.00", 100, 5)).toBe(0);
  });
  it("keeps a reported non-zero amount", () => {
    expect(resolveBulkOcrVatAmount("4.5", 100, 5)).toBe(4.5);
  });
  it("infers from the rate only when absent or unparseable", () => {
    expect(resolveBulkOcrVatAmount(undefined, 100, 5)).toBe(5);
    expect(resolveBulkOcrVatAmount(null, 100, 5)).toBe(5);
    expect(resolveBulkOcrVatAmount("", 100, 5)).toBe(5);
    expect(resolveBulkOcrVatAmount("n/a", 100, 5)).toBe(5);
    expect(resolveBulkOcrVatAmount(undefined, 100, 0)).toBe(0);
  });
});
