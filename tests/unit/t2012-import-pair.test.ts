import { describe, expect, it } from "vitest";
import {
  assertImportRecoveryWithinImportVat,
  calculateVatWorkpaperTotals,
} from "../../server/services/firm-vat-workspace.service";

const base = {
  vat201Box: null,
  emirate: null,
  taxableAmount: "0",
  vatAmount: "0",
  adjustmentAmount: "0",
  status: "approved",
};
const doc = "11111111-1111-4111-8111-111111111111";
const pulledImport = (over: Record<string, unknown> = {}) => ({
  ...base,
  rowCategory: "import",
  taxableAmount: "10000",
  vatAmount: "500",
  sourceMethod: "generated",
  sourceDocumentId: doc,
  ...over,
});
const partner = (over: Record<string, unknown> = {}) => ({
  ...base,
  rowCategory: "reverse_charge_input",
  taxableAmount: "10000",
  vatAmount: "500",
  sourceMethod: "generated",
  sourceDocumentId: doc,
  ...over,
});

describe("T-2012 pulled import pair", () => {
  it("both approved: Box 6 and Box 10 count once, no mirror", () => {
    const t = calculateVatWorkpaperTotals([pulledImport(), partner()] as never);
    expect(t.box6ImportsVat).toBe(500);
    expect(t.box10ReverseChargeVat).toBe(500);
    expect(t.box13RecoverableTax).toBe(500);
  });

  it("import excluded, recovery approved: the recovery is not counted", () => {
    const t = calculateVatWorkpaperTotals([
      pulledImport({ status: "excluded" }),
      partner(),
    ] as never);
    expect(t.box6ImportsVat).toBe(0);
    expect(t.box10ReverseChargeVat).toBe(0);
    expect(t.box13RecoverableTax).toBe(0);
  });

  it("recovery excluded, import approved: Box 6 counts, nothing recovered, no mirror", () => {
    const t = calculateVatWorkpaperTotals([
      pulledImport(),
      partner({ status: "excluded" }),
    ] as never);
    expect(t.box6ImportsVat).toBe(500);
    expect(t.box10ReverseChargeVat).toBe(0);
    expect(t.box13RecoverableTax).toBe(0);
  });

  it("a generated reverse-charge bill with no import partner still counts", () => {
    const t = calculateVatWorkpaperTotals([partner({ sourceDocumentId: "other" })] as never);
    expect(t.box10ReverseChargeVat).toBe(500);
  });

  it("one manual recovery row no longer zeroes the mirror of the other import", () => {
    const imp = (vat: string) => ({
      ...base,
      rowCategory: "import",
      taxableAmount: "10000",
      vatAmount: vat,
    });
    const rec = {
      ...base,
      rowCategory: "import_recovery",
      taxableAmount: "6000",
      vatAmount: "300",
    };
    const t = calculateVatWorkpaperTotals([imp("500"), imp("400"), rec] as never);
    // recovery covers the 500 import; the 400 import is still mirrored: 300 + 400
    expect(t.box13RecoverableTax).toBe(700);
    // single import with its recovery stays as before
    expect(calculateVatWorkpaperTotals([imp("500"), rec] as never).box13RecoverableTax).toBe(300);
  });
});

describe("T-2012 cap", () => {
  it("an excluded generated partner leaves the import's headroom to a manual recovery", () => {
    const manual = { ...base, rowCategory: "import_recovery", vatAmount: "300" };
    expect(() =>
      assertImportRecoveryWithinImportVat([
        pulledImport(),
        partner({ status: "excluded" }),
        manual,
      ] as never)
    ).not.toThrow();
    expect(() =>
      assertImportRecoveryWithinImportVat([pulledImport(), partner(), manual] as never)
    ).toThrow();
  });

  it("a generated partner above its own import VAT is refused; RC bills without import are not", () => {
    expect(() =>
      assertImportRecoveryWithinImportVat([pulledImport(), partner({ vatAmount: "600" })] as never)
    ).toThrow();
    expect(() =>
      assertImportRecoveryWithinImportVat([
        pulledImport({ status: "excluded" }),
        partner({ vatAmount: "600" }),
      ] as never)
    ).not.toThrow();
    expect(() =>
      assertImportRecoveryWithinImportVat([
        partner({ sourceDocumentId: "svc", vatAmount: "600" }),
      ] as never)
    ).not.toThrow();
  });
});
