import { describe, expect, it } from "vitest";
import {
  IMPORT_RECOVERY_REASON,
  assertImportRecoveryWithinImportVat,
  calculateVatWorkpaperTotals,
  isImportRecoveryRow,
  validateVatWorkpaperRow,
} from "../../server/services/firm-vat-workspace.service";

const wp = { periodStart: new Date("2026-07-01"), periodEnd: new Date("2026-09-30") } as never;
const base = {
  vat201Box: null,
  emirate: null,
  taxableAmount: "0",
  vatAmount: "0",
  adjustmentAmount: "0",
  status: "approved",
};
const importRow = { ...base, rowCategory: "import", taxableAmount: "10000", vatAmount: "500" };
const check = (row: Record<string, unknown>, opts?: Record<string, boolean>) =>
  validateVatWorkpaperRow(wp, row as never, opts);

describe("T-2010 import recovery category", () => {
  it("counts an import_recovery row in Box 10 and Box 13 without mirroring the import", () => {
    const totals = calculateVatWorkpaperTotals([
      importRow,
      { ...base, rowCategory: "import_recovery", taxableAmount: "6000", vatAmount: "300" },
    ] as never);
    expect(totals.box10ReverseChargeVat).toBe(300);
    expect(totals.box13RecoverableTax).toBe(300);
  });

  it("still honours the legacy reason on a reverse_charge_input row", () => {
    const row = {
      ...base,
      rowCategory: "reverse_charge_input",
      taxableAmount: "6000",
      vatAmount: "300",
      vatOverrideReason: IMPORT_RECOVERY_REASON,
    };
    expect(isImportRecoveryRow(row)).toBe(true);
    expect(calculateVatWorkpaperTotals([importRow, row] as never).box13RecoverableTax).toBe(300);
  });

  it("a reason never lifts a manual row above 5%, and is category-bound", () => {
    const over = { rowCategory: "standard_expense", taxableAmount: 1000, vatAmount: 300 };
    expect(() => check({ ...over, vatOverrideReason: "trust me" })).toThrow();
    expect(() =>
      check({
        ...over,
        rowCategory: "standard_sale",
        vatOverrideReason: "Customs import VAT",
        emirate: "dubai",
      })
    ).toThrow();
    expect(() =>
      check({ ...over, rowCategory: "zero_rated_sale", vatOverrideReason: "x" })
    ).toThrow();
    // under-recovery on an input-side row with a reason is fine
    expect(() =>
      check({ ...over, vatAmount: 20, vatOverrideReason: "partial exemption" })
    ).not.toThrow();
    expect(() => check({ ...over, vatAmount: 20 })).toThrow();
    // bound reasons
    expect(() =>
      check({
        rowCategory: "import",
        taxableAmount: 10000,
        vatAmount: 512.4,
        vatOverrideReason: "Customs import VAT",
      })
    ).not.toThrow();
  });

  it("skips the rate check only for engine / stored generated rows", () => {
    const row = { rowCategory: "standard_expense", taxableAmount: 1000, vatAmount: 300 };
    expect(() => check(row, { engineGenerated: true })).not.toThrow();
    expect(() => check(row, { storedGenerated: true })).not.toThrow();
    expect(() => check({ ...row, sourceMethod: "generated" })).toThrow();
  });

  it("import_recovery must be 0 <= VAT <= 5% of taxable", () => {
    const rec = { rowCategory: "import_recovery" };
    expect(() => check({ ...rec, taxableAmount: 0, vatAmount: 50000 })).toThrow();
    expect(() => check({ ...rec, taxableAmount: 1000, vatAmount: -5 })).toThrow();
    expect(() => check({ ...rec, taxableAmount: 1000, vatAmount: 30 })).not.toThrow();
    expect(() => check({ ...rec, taxableAmount: 1000, vatAmount: 50 })).not.toThrow();
  });

  it("refuses approved import_recovery above approved import VAT", () => {
    const rec = { rowCategory: "import_recovery", status: "approved", vatAmount: "300" };
    expect(() => assertImportRecoveryWithinImportVat([rec])).toThrow();
    expect(() => assertImportRecoveryWithinImportVat([rec, importRow as never])).not.toThrow();
    expect(() => assertImportRecoveryWithinImportVat([{ ...rec, status: "draft" }])).not.toThrow();
  });

  it("negative import VAT with no recovery does not throw; manual box6/7 adjustments add headroom", () => {
    const negImport = { ...importRow, vatAmount: "-500" };
    expect(() => assertImportRecoveryWithinImportVat([negImport] as never)).not.toThrow();
    const rec = { ...base, rowCategory: "import_recovery", vatAmount: "300" };
    expect(() => assertImportRecoveryWithinImportVat([rec] as never)).toThrow();
    const adj = {
      ...base,
      rowCategory: "manual_adjustment",
      vat201Box: "box7ImportsAdjVat",
      adjustmentAmount: "300",
    };
    expect(() => assertImportRecoveryWithinImportVat([rec, adj] as never)).not.toThrow();
  });

  it("import_recovery rejects a negative taxable amount", () => {
    expect(() =>
      check({ rowCategory: "import_recovery", taxableAmount: -1000, vatAmount: 0 })
    ).toThrow();
  });

  it("a pulled import already recovered by its generated partner is no headroom; legacy tag counts", () => {
    const doc = "11111111-1111-4111-8111-111111111111";
    const pulled = {
      ...importRow,
      sourceMethod: "generated",
      sourceDocumentId: doc,
      vatAmount: "500",
    };
    const partner = {
      ...base,
      rowCategory: "reverse_charge_input",
      vatAmount: "500",
      sourceMethod: "generated",
      sourceDocumentId: doc,
    };
    const manual = { ...base, rowCategory: "import_recovery", vatAmount: "500" };
    expect(() => assertImportRecoveryWithinImportVat([pulled, partner, manual] as never)).toThrow();
    const legacy = {
      ...base,
      rowCategory: "reverse_charge_input",
      vatAmount: "600",
      vatOverrideReason: IMPORT_RECOVERY_REASON,
    };
    expect(() => assertImportRecoveryWithinImportVat([importRow, legacy] as never)).toThrow();
  });
});

describe("T-2010 export label round-trip", () => {
  it("the exported import_recovery label and value parse back to import_recovery", async () => {
    const { normalizeVatRowCategory } = await import("../../shared/vat-workpaper-grid");
    expect(normalizeVatRowCategory("Import recovery")).toBe("import_recovery");
    expect(normalizeVatRowCategory("import_recovery")).toBe("import_recovery");
    expect(normalizeVatRowCategory("Import recoveries")).toBe("import_recovery");
    expect(normalizeVatRowCategory("Import")).toBe("import");
    expect(normalizeVatRowCategory("Import adjustments")).toBe("import_adjustment");
  });
});
