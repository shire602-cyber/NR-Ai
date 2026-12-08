import { describe, expect, it } from "vitest";
import { quoteLineNetFils } from "../../server/services/pdf-quote.service";
import { toFils } from "../../shared/money";
import type { Quote, QuoteLine } from "../../shared/schema";

function line(over: Partial<QuoteLine>): QuoteLine {
  return {
    id: "l",
    quoteId: "q",
    description: "x",
    quantity: 1,
    unitPrice: 0,
    vatRate: 0.05,
    vatSupplyType: "standard_rated",
    discountType: null,
    discountValue: null,
    discountAmount: 0,
    billedQuantity: 0,
    productId: null,
    costCenterId: null,
    ...over,
  } as QuoteLine;
}

const quote = (over: Partial<Quote> = {}) =>
  ({ discountType: null, discountValue: null, ...over }) as Quote;

describe("T-673 quote PDF line amounts", () => {
  it("nets an amount-discounted and a percent-discounted line so the lines sum to the subtotal", () => {
    const lines = [
      line({ quantity: 3, unitPrice: 100, discountType: "amount", discountValue: 50 }),
      line({ quantity: 2, unitPrice: 49.99, discountType: "percent", discountValue: 15 }),
      line({ quantity: 1, unitPrice: 10 }),
    ];
    const nets = quoteLineNetFils(quote(), lines);
    // 300.00 - 50.00 = 250.00; 99.98 - 15% (14.997 -> 15.00) = 84.98; 10.00
    expect(nets).toEqual([25000, 8498, 1000]);
    expect(nets.reduce((a, b) => a + b, 0)).toBe(toFils(344.98));
  });

  it("includes the allocated document discount so lines still add up", () => {
    const lines = [
      line({ quantity: 1, unitPrice: 100, discountType: "amount", discountValue: 10 }),
      line({ quantity: 1, unitPrice: 100, discountType: "percent", discountValue: 10 }),
    ];
    const nets = quoteLineNetFils(quote({ discountType: "amount", discountValue: 19 }), lines);
    // after line discounts 90 + 90 = 180; minus 19 -> 161
    expect(nets.reduce((a, b) => a + b, 0)).toBe(16100);
    expect(nets).toHaveLength(2);
  });
});
