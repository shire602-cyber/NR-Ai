import { describe, expect, it } from "vitest";
import { ApiError } from "../../client/src/lib/queryClient";
import { isVatReconciliationDifference } from "../../client/src/lib/vat-reconciliation-error";

describe("isVatReconciliationDifference (T-642)", () => {
  it("matches on the code even when the message is Arabic", () => {
    const err = new ApiError("إقرار ضريبة القيمة المضافة لا يتفق مع حسابات الضريبة الرقابية", 409, {
      code: "VAT_RECONCILIATION_DIFFERENCE",
    });
    expect(isVatReconciliationDifference(err)).toBe(true);
  });

  it("does not match another code, even with the English phrase", () => {
    const err = new ApiError("Does not match the VAT control accounts", 409, { code: "OTHER" });
    expect(isVatReconciliationDifference(err)).toBe(false);
  });

  it("does not match plain errors or errors without a body", () => {
    expect(isVatReconciliationDifference(new Error("VAT control accounts"))).toBe(false);
    expect(isVatReconciliationDifference(new ApiError("x", 500))).toBe(false);
    expect(isVatReconciliationDifference(null)).toBe(false);
  });
});
