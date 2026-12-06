import { describe, expect, it } from "vitest";
import { calculateVatWorkpaperTotals } from "../../server/services/firm-vat-workspace.service";
import { deriveTotals, VAT201_BOX_KEYS, type Vat201Fils } from "../../server/tax/vat-boxes";

const row = (o: Record<string, unknown>) => ({ status: "approved", ...o }) as any;

describe("T-616 workpaper Boxes 12-14 include the Adjustment columns", () => {
  const rows = [
    row({
      rowCategory: "standard_sale",
      vat201Box: "box1bDubaiAmount",
      emirate: "dubai",
      taxableAmount: 1000,
      vatAmount: 50,
      adjustmentAmount: 7.25,
    }),
    row({
      rowCategory: "standard_expense",
      vat201Box: "box9ExpensesAmount",
      emirate: null,
      taxableAmount: 200,
      vatAmount: 10,
      adjustmentAmount: -2.5,
    }),
  ];

  it("equals vat-boxes deriveTotals for the same inputs", () => {
    const t = calculateVatWorkpaperTotals(rows);
    const fils = Object.fromEntries(
      VAT201_BOX_KEYS.map((k) => [k, Math.round(((t as any)[k] ?? 0) * 100)])
    ) as Vat201Fils;
    const d = deriveTotals(fils);
    expect(t.box8TotalAdj).toBe(7.25);
    expect(t.box11TotalAdj).toBe(-2.5);
    expect(Math.round(t.box12TotalDueTax * 100)).toBe(d.box12TotalDueTax);
    expect(Math.round(t.box13RecoverableTax * 100)).toBe(d.box13RecoverableTax);
    expect(Math.round(t.box14PayableTax * 100)).toBe(d.box14PayableTax);
    expect(t.box12TotalDueTax).toBe(57.25);
    expect(t.box13RecoverableTax).toBe(7.5);
    expect(t.box14PayableTax).toBe(49.75);
  });

  it("adds import VAT recovery on top of Box 11 VAT and adjustments", () => {
    const t = calculateVatWorkpaperTotals([
      ...rows,
      row({
        rowCategory: "import",
        vat201Box: "box6ImportsAmount",
        emirate: null,
        taxableAmount: 4000,
        vatAmount: 200,
        adjustmentAmount: 0,
      }),
    ]);
    expect(t.box12TotalDueTax).toBe(257.25);
    expect(t.box13RecoverableTax).toBe(207.5);
    expect(t.box14PayableTax).toBe(49.75);
  });
});
