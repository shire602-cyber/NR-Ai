import { describe, expect, it } from "vitest";
import { computeSalesDocument } from "../../server/services/document-totals.service";
import {
  proRateFils,
  quoteStageDiscounts,
  type QuoteStageLine,
} from "../../server/services/quote-progress-billing";

type Q = Omit<QuoteStageLine, "billedBefore" | "billQty">;
type Doc = { type?: string; value?: number };

/** Bill the quote in stages (qty per line per stage) and return each stage's invoice totals. */
function runStages(quote: Q[], doc: Doc, stages: number[][]) {
  const billed = quote.map(() => 0);
  return stages.map((qtys) => {
    const lines = quote.map((l, i) => ({ ...l, billedBefore: billed[i], billQty: qtys[i] }));
    const d = quoteStageDiscounts(lines, doc);
    const picked = lines.map((l, i) => ({ l, i })).filter(({ l }) => l.billQty > 0);
    const totals = computeSalesDocument(
      picked.map(({ l, i }) => ({
        quantity: l.billQty,
        unitPriceFils: l.unitPriceFils,
        vatRate: l.vatRate,
        vatSupplyType: l.vatSupplyType ?? null,
        discountType: d.lines[i].discountType,
        discountValue: d.lines[i].discountValue,
      })),
      {
        discountType: d.document?.discountType ?? null,
        discountValue: d.document?.discountValue ?? null,
      }
    );
    qtys.forEach((q, i) => (billed[i] += q));
    return totals;
  });
}
const fullOf = (quote: Q[], doc: Doc) =>
  computeSalesDocument(
    quote.map((l) => ({
      quantity: l.quantity,
      unitPriceFils: l.unitPriceFils,
      vatRate: l.vatRate,
      vatSupplyType: l.vatSupplyType ?? null,
      discountType: l.discountType ?? null,
      discountValue: l.discountValue ?? null,
    })),
    { discountType: doc.type ?? null, discountValue: doc.value ?? null }
  );
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

describe("T-624 staged totals", () => {
  const pct: Q[] = [
    { quantity: 3, unitPriceFils: 3333, vatRate: 5, discountType: "percent", discountValue: 12.5 },
    { quantity: 7, unitPriceFils: 1999, vatRate: 5, discountType: "percent", discountValue: 3 },
  ];

  it("staged percent line and document discounts add up to the quote subtotal", () => {
    const doc = { type: "percent", value: 8 };
    const stages = runStages(pct, doc, [
      [1, 3],
      [2, 4],
    ]);
    expect(sum(stages.map((s) => s.subtotalFils))).toBe(fullOf(pct, doc).subtotalFils);
    expect(sum(stages.map((s) => s.discountFils))).toBe(fullOf(pct, doc).discountFils);
  });

  it("stages billing different line subsets with mixed VAT rates", () => {
    const mixed: Q[] = [
      { quantity: 4, unitPriceFils: 2500, vatRate: 5, discountType: "amount", discountValue: 9.99 },
      { quantity: 2, unitPriceFils: 7777, vatRate: 0, vatSupplyType: "zero_rated" },
    ];
    const doc = { type: "amount", value: 5.55 };
    const stages = runStages(mixed, doc, [
      [0, 1],
      [3, 0],
      [1, 1],
    ]);
    const full = fullOf(mixed, doc);
    expect(sum(stages.map((s) => s.subtotalFils))).toBe(full.subtotalFils);
    expect(Math.abs(sum(stages.map((s) => s.vatFils)) - full.vatFils)).toBeLessThanOrEqual(3);
  });

  it("three stages sum exactly", () => {
    const doc = { type: "amount", value: 10 };
    const q: Q[] = [
      { quantity: 3, unitPriceFils: 10_001, vatRate: 5, discountType: "amount", discountValue: 1 },
    ];
    const stages = runStages(q, doc, [[1], [1], [1]]);
    expect(sum(stages.map((s) => s.subtotalFils))).toBe(fullOf(q, doc).subtotalFils);
    expect(sum(stages.map((s) => s.discountFils))).toBe(fullOf(q, doc).discountFils);
  });

  it("a quote never fully billed keeps discounts proportional and below the full discount", () => {
    const doc = { type: "amount", value: 10 };
    const q: Q[] = [
      { quantity: 4, unitPriceFils: 5000, vatRate: 5, discountType: "amount", discountValue: 8 },
    ];
    const stages = runStages(q, doc, [[1], [1]]);
    const full = fullOf(q, doc);
    const billed = sum(stages.map((s) => s.discountFils));
    expect(billed).toBe(proRateFils(full.discountFils, 2, 4));
    expect(billed).toBeLessThan(full.discountFils);
  });

  it("clamps the document discount to the stage base on a near-total discount", () => {
    const q: Q[] = [{ quantity: 1.5, unitPriceFils: 3, vatRate: 5 }];
    const doc = { type: "percent", value: 100 };
    const stages = runStages(q, doc, [[0.5], [1]]);
    for (const s of stages) expect(s.subtotalFils).toBeGreaterThanOrEqual(0);
  });
});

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
