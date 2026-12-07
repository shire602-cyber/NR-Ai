import { describe, expect, it } from "vitest";

import {
  calculateVatWorkpaperTotals,
  mapVatWorkpaperRowToBox,
  reverseChargeImbalanceWarning,
  validateVatWorkpaperRow,
} from "../../server/services/firm-vat-workspace.service";

describe("reverseChargeImbalanceWarning (A-B9)", () => {
  const base = () => ({ box3ReverseChargeVat: 0, box10ReverseChargeVat: 0 }) as any;
  it("returns null when there is no reverse-charge activity", () => {
    expect(reverseChargeImbalanceWarning(base())).toBeNull();
  });
  it("returns null when both legs match", () => {
    expect(
      reverseChargeImbalanceWarning({
        ...base(),
        box3ReverseChargeVat: 50,
        box10ReverseChargeVat: 50,
      })
    ).toBeNull();
  });
  it("warns when only the output leg is entered", () => {
    const w = reverseChargeImbalanceWarning({
      ...base(),
      box3ReverseChargeVat: 50,
      box10ReverseChargeVat: 0,
    });
    expect(w).toBeTruthy();
    expect(w).toContain("Box 3");
    expect(w).toContain("Box 10");
  });
});

describe("firm VAT workspace totals", () => {
  it("maps approved VAT workpaper rows into VAT 201 totals and excludes drafts", () => {
    const totals = calculateVatWorkpaperTotals([
      {
        rowCategory: "standard_sale",
        vat201Box: "box1bDubaiAmount",
        emirate: "dubai",
        taxableAmount: 1000,
        vatAmount: 50,
        adjustmentAmount: 0,
        status: "approved",
      },
      {
        rowCategory: "standard_sale",
        vat201Box: "box1cSharjahAmount",
        emirate: "sharjah",
        taxableAmount: 500,
        vatAmount: 25,
        adjustmentAmount: 5,
        status: "approved",
      },
      {
        rowCategory: "standard_expense",
        vat201Box: "box9ExpensesAmount",
        emirate: null,
        taxableAmount: 200,
        vatAmount: 10,
        adjustmentAmount: 0,
        status: "approved",
      },
      {
        rowCategory: "standard_expense",
        vat201Box: "box9ExpensesAmount",
        emirate: null,
        taxableAmount: 999,
        vatAmount: 99,
        adjustmentAmount: 0,
        status: "draft",
      },
    ] as any);

    expect(totals.box1bDubaiAmount).toBe(1000);
    expect(totals.box1bDubaiVat).toBe(50);
    expect(totals.box1cSharjahAmount).toBe(500);
    expect(totals.box1cSharjahVat).toBe(25);
    expect(totals.box8TotalAmount).toBe(1500);
    expect(totals.box8TotalVat).toBe(75);
    expect(totals.box8TotalAdj).toBe(5);
    expect(totals.box9ExpensesVat).toBe(10);
    expect(totals.box11TotalVat).toBe(10);
    // T-616: Box 12 = 75 + 5 adj = 80; Box 13 = 10; Box 14 = 70.
    expect(totals.box12TotalDueTax).toBe(80);
    expect(totals.box14PayableTax).toBe(70);
  });

  it("lets manual adjustments affect source boxes while derived boxes are recalculated", () => {
    const totals = calculateVatWorkpaperTotals([
      {
        rowCategory: "standard_sale",
        vat201Box: "box1bDubaiAmount",
        emirate: "dubai",
        taxableAmount: 1000,
        vatAmount: 50,
        adjustmentAmount: 0,
        status: "approved",
      },
      {
        rowCategory: "manual_adjustment",
        vat201Box: "box9ExpensesVat",
        emirate: null,
        taxableAmount: 0,
        vatAmount: 0,
        adjustmentAmount: 7,
        status: "approved",
      },
    ] as any);

    expect(totals.box9ExpensesVat).toBe(7);
    expect(totals.box11TotalVat).toBe(7);
    expect(totals.box14PayableTax).toBe(43);
  });
});

describe("firm VAT workspace row mapping", () => {
  it("maps standard sales to the emirate-specific VAT 201 box", () => {
    expect(mapVatWorkpaperRowToBox({ rowCategory: "standard_sale", emirate: "dubai" })).toBe(
      "box1bDubaiAmount"
    );
    expect(
      mapVatWorkpaperRowToBox({ rowCategory: "standard_sale", emirate: "ras_al_khaimah" })
    ).toBe("box1fRasAlKhaimahAmount");
  });

  it("rejects manual adjustments to derived VAT 201 total boxes", () => {
    expect(() =>
      mapVatWorkpaperRowToBox({
        rowCategory: "manual_adjustment",
        vat201Box: "box14PayableTax",
      })
    ).toThrow("Manual adjustment VAT 201 box is not supported");
  });
});

describe("validateVatWorkpaperRow rate check (T-632)", () => {
  const workpaper = {
    periodStart: new Date("2026-04-01"),
    periodEnd: new Date("2026-06-30"),
  } as any;
  // 1,000.00 taxable with 49.00 VAT: a 1.00 gap, beyond the 1-fil tolerance of the manual check.
  const nonFivePercent = {
    rowCategory: "standard_sale",
    emirate: "dubai",
    taxableAmount: 1000,
    vatAmount: 49,
    documentDate: "2026-05-10",
  } as any;

  it("refuses a manual row whose VAT is not 5%", () => {
    expect(() => validateVatWorkpaperRow(workpaper, nonFivePercent)).toThrowError(
      expect.objectContaining({ code: "VAT_RATE_MISMATCH" })
    );
    // a sourceMethod on the input is not trusted: only the pull path sets engineGenerated
    expect(() =>
      validateVatWorkpaperRow(workpaper, { ...nonFivePercent, sourceMethod: "generated" })
    ).toThrowError(expect.objectContaining({ code: "VAT_RATE_MISMATCH" }));
  });

  it("accepts the same figures from the pull-from-books engine", () => {
    expect(() =>
      validateVatWorkpaperRow(workpaper, nonFivePercent, { engineGenerated: true })
    ).not.toThrow();
    // zero-rated engine row carrying VAT (partial exemption / rounding) does not abort the pull
    expect(() =>
      validateVatWorkpaperRow(
        workpaper,
        { ...nonFivePercent, rowCategory: "zero_rated_sale", vatAmount: 0.01 },
        { engineGenerated: true }
      )
    ).not.toThrow();
  });
});
