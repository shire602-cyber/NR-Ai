import { describe, expect, it } from "vitest";
import { proRateFils, quoteStageDiscounts } from "../../server/services/quote-progress-billing";

describe("T-624 proRateFils", () => {
  it("rounds half-up and returns the whole when complete", () => {
    expect(proRateFils(1000, 1, 3)).toBe(333);
    expect(proRateFils(1000, 2, 3)).toBe(667);
    expect(proRateFils(1000, 3, 3)).toBe(1000);
    expect(proRateFils(5, 1, 2)).toBe(3);
    expect(proRateFils(1000, 0, 3)).toBe(0);
  });
});

describe("T-624 quoteStageDiscounts", () => {
  const base = { quantity: 3, unitPriceFils: 10_000, vatRate: 5 };
  // gross 30000 fils, amount discount 10.00 = 1000 fils on the line.
  const line = { ...base, discountType: "amount", discountValue: 10 };
  const quoteDisc = { type: "amount", value: 10 };

  it("pro-rates a line amount discount and the stages sum to the full discount", () => {
    const s1 = quoteStageDiscounts([{ ...line, billedBefore: 0, billQty: 1 }], quoteDisc);
    const s2 = quoteStageDiscounts([{ ...line, billedBefore: 1, billQty: 2 }], quoteDisc);
    expect(s1.lines[0]).toEqual({ discountType: "amount", discountValue: 3.33 });
    expect(s2.lines[0]).toEqual({ discountType: "amount", discountValue: 6.67 });
    // Document discount 10.00 = 1000 fils: a third at stage 1, the remainder at stage 2.
    expect(s1.documentDiscountFils).toBeGreaterThan(0);
    expect(s1.documentDiscountFils + s2.documentDiscountFils).toBe(1000);
  });

  it("keeps the original discounts when the whole quote is billed at once", () => {
    const r = quoteStageDiscounts([{ ...line, billedBefore: 0, billQty: 3 }], {
      type: "percent",
      value: 10,
    });
    expect(r.lines[0]).toEqual({ discountType: "amount", discountValue: 10 });
    expect(r.document).toEqual({ discountType: "percent", discountValue: 10 });
  });

  it("returns no discount when the quote has none", () => {
    const r = quoteStageDiscounts([{ ...base, billedBefore: 0, billQty: 1 }], {});
    expect(r.lines[0]).toEqual({ discountType: null, discountValue: null });
    expect(r.document).toBeNull();
  });
});
