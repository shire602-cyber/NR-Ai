import { describe, expect, it } from "vitest";
import {
  creditLineFromInvoiceLine,
  creditLinePayload,
} from "../../client/src/lib/credit-note-lines";

const vat = { vatRate: 0.05, vatSupplyType: "standard_rated" };

describe("T-1072 credit note lines copied from an invoice", () => {
  it("keeps the product, discount, cost centre, account and margin of the invoice line", () => {
    const line = creditLineFromInvoiceLine({
      description: "Widget",
      quantity: "2.00",
      unitPrice: "100.00",
      vatRate: "0.05",
      vatSupplyType: "standard_rated",
      discountType: "percent",
      discountValue: "10",
      productId: "p1",
      costCenterId: "c1",
      revenueAccountId: "a1",
    });
    expect(creditLinePayload(line, vat)).toEqual({
      description: "Widget",
      quantity: 2,
      unitPrice: 100,
      ...vat,
      discountType: "percent",
      discountValue: 10,
      productId: "p1",
      costCenterId: "c1",
      revenueAccountId: "a1",
    });
  });

  it("scales an amount discount and a margin purchase cost to the credited quantity", () => {
    const line = {
      ...creditLineFromInvoiceLine({
        description: "Used car",
        quantity: 4,
        unitPrice: 100,
        vatRate: 0.05,
        discountType: "amount",
        discountValue: 40,
        marginScheme: true,
        marginPurchaseCost: 200,
      }),
      quantity: 1,
    };
    expect(creditLinePayload(line, vat)).toMatchObject({
      discountType: "amount",
      discountValue: 10,
      marginScheme: true,
      marginPurchaseCost: 50,
    });
  });

  it("sends a plain line unchanged when the invoice line has nothing extra", () => {
    const line = creditLineFromInvoiceLine({
      description: "Fee",
      quantity: 1,
      unitPrice: 50,
      vatRate: 0.05,
    });
    expect(Object.keys(creditLinePayload(line, vat)).sort()).toEqual(
      ["description", "quantity", "unitPrice", "vatRate", "vatSupplyType"].sort()
    );
  });
});

describe("T-1072 credit preview before saving", () => {
  const line = (over = {}) => ({
    description: "A",
    quantity: 1,
    unitPrice: 100,
    vatRate: 0.05,
    sourceQuantity: 1,
    ...over,
  });

  it("applies the invoice percentage: one line of two credits 94.50 with VAT 4.50", async () => {
    const { previewCreditTotals } = await import("../../client/src/lib/credit-note-lines");
    expect(
      previewCreditTotals([line()], { type: "percent", value: 10, baseFils: 20000 })
    ).toMatchObject({ subtotal: 90, vat: 4.5, total: 94.5, invoiceDiscount: 10 });
  });

  it("shares an invoice discount amount pro-rata and shows the line discount", async () => {
    const { previewCreditTotals } = await import("../../client/src/lib/credit-note-lines");
    const r = previewCreditTotals(
      [line({ quantity: 2, sourceQuantity: 2, discountType: "percent", discountValue: 10 })],
      { type: "amount", value: 18, baseFils: 18000 }
    );
    expect(r).toMatchObject({ lineDiscount: 20, invoiceDiscount: 18, subtotal: 162, vat: 8.1 });
  });
});
