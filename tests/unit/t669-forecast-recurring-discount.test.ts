/**
 * T-669: the cash-flow forecast prices a recurring-invoice run like the invoice itself, with the
 * line discount applied before VAT (it used to ignore discountType / discountValue).
 */
import { describe, expect, it } from "vitest";
import { recurringInvoiceGrossAed } from "../../server/services/cashflow-forecast.service";

const base = { description: "Retainer", quantity: 2, unitPrice: 100, vatRate: 0.05 };

describe("T-669 recurring-invoice forecast gross", () => {
  it("no discount: net 200 + 5% VAT = 210", () => {
    expect(recurringInvoiceGrossAed([{ ...base, vatSupplyType: "standard_rated" }])).toBe(210);
  });

  it("percent discount comes off before VAT: 200 - 10% = 180, VAT 9, gross 189", () => {
    const line = {
      ...base,
      vatSupplyType: "standard_rated",
      discountType: "percent",
      discountValue: 10,
    };
    expect(recurringInvoiceGrossAed([line])).toBe(189);
  });

  it("amount discount comes off before VAT: 200 - 50 = 150, VAT 7.50, gross 157.50", () => {
    const line = {
      ...base,
      vatSupplyType: "standard_rated",
      discountType: "amount",
      discountValue: 50,
    };
    expect(recurringInvoiceGrossAed([line])).toBe(157.5);
  });

  it("a template that does not price contributes nothing", () => {
    expect(recurringInvoiceGrossAed("nope")).toBe(0);
    const over = { ...base, discountType: "amount", discountValue: 500 };
    expect(recurringInvoiceGrossAed([over])).toBe(0);
  });
});
