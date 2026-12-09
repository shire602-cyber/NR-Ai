import { describe, expect, it } from "vitest";
import {
  assertImportRecoveryWithinImportVat,
  calculateVatWorkpaperTotals,
  importRecoveryMirrorWarning,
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

  describe("explicit recovery row keeps the T-2010 rule (mirror off)", () => {
    const imp = (vat: string) => ({
      ...base,
      rowCategory: "import",
      taxableAmount: "10000",
      vatAmount: vat,
    });
    const rec = (vat: string) => ({
      ...base,
      rowCategory: "import_recovery",
      taxableAmount: "6000",
      vatAmount: vat,
    });

    it("nil recovery row: import 500 + recovery 0 gives Box 13 of 0", () => {
      expect(calculateVatWorkpaperTotals([imp("500"), rec("0")] as never).box13RecoverableTax).toBe(
        0
      );
    });

    it("one pro-rata row 600 over imports 500 + 400 + 300 gives Box 13 of 600", () => {
      const rows = [imp("500"), imp("400"), imp("300"), rec("600")];
      expect(calculateVatWorkpaperTotals(rows as never).box13RecoverableTax).toBe(600);
    });

    it("single import 500 + recovery 300 gives 300", () => {
      expect(
        calculateVatWorkpaperTotals([imp("500"), rec("300")] as never).box13RecoverableTax
      ).toBe(300);
    });

    it("no explicit row: the mirror still covers every manual import", () => {
      expect(
        calculateVatWorkpaperTotals([imp("500"), imp("400")] as never).box13RecoverableTax
      ).toBe(900);
    });

    it("warns only with an approved explicit row and more than one manual import", () => {
      expect(importRecoveryMirrorWarning([imp("500"), imp("400"), rec("600")] as never)?.code).toBe(
        "IMPORT_RECOVERY_MIRROR_OFF"
      );
      expect(importRecoveryMirrorWarning([imp("500"), rec("300")] as never)).toBeNull();
      expect(importRecoveryMirrorWarning([imp("500"), imp("400")] as never)).toBeNull();
      expect(
        importRecoveryMirrorWarning([
          imp("500"),
          imp("400"),
          { ...rec("600"), status: "draft" },
        ] as never)
      ).toBeNull();
    });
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
