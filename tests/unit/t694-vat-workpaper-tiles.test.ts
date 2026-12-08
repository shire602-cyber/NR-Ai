/** T-694: Output/Input tiles read Box 12 / Box 13 so they subtract to Box 14 net payable. */
import { describe, expect, it } from "vitest";
import { vatWorkpaperTiles } from "../../client/src/lib/vat-workpaper-tiles";

describe("T-694 vatWorkpaperTiles", () => {
  it("uses Box 12 and Box 13 so the tiles subtract to net payable", () => {
    const totals = {
      box8TotalVat: 100,
      box8TotalAdj: -10,
      box12TotalDueTax: 90,
      box11TotalVat: 20,
      box13RecoverableTax: 35, // includes import-VAT recovery
      box14PayableTax: 55,
    };
    const { outputVat, inputVat, payableVat } = vatWorkpaperTiles(totals);
    expect(outputVat).toBe(90);
    expect(inputVat).toBe(35);
    expect(outputVat - inputVat).toBe(payableVat);
  });

  it("falls back to Box 8 / Box 11 for a snapshot without Box 12 / 13, and to 0", () => {
    expect(vatWorkpaperTiles({ box8TotalVat: 7, box11TotalVat: 3 })).toMatchObject({
      outputVat: 7,
      inputVat: 3,
    });
    expect(vatWorkpaperTiles({})).toEqual({ outputVat: 0, inputVat: 0, payableVat: 0 });
  });
});
