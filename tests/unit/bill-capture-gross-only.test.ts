import { describe, expect, it } from "vitest";
import { mapExtractionToBillDraft } from "../../shared/bill-capture";

const ctx = { suppliers: [], companyTrn: null };

describe("T-635: gross-only extraction with stated zero VAT", () => {
  it("does not assume 5% when the document stated VAT 0", () => {
    const r = mapExtractionToBillDraft({ total: 100, vatAmount: 0 }, ctx);
    const line = r.draft.line_items[0];
    expect(line.vat_supply_type).toBe("zero_rated");
    expect(Number(line.unit_price) * line.quantity).toBeCloseTo(100, 2);
  });

  it("still infers 5% when no VAT was stated", () => {
    const r = mapExtractionToBillDraft({ total: 105 }, ctx);
    const line = r.draft.line_items[0];
    expect(line.vat_supply_type).toBe("standard_rated");
    expect(Number(line.unit_price) * line.quantity).toBeCloseTo(100, 2);
  });
});
