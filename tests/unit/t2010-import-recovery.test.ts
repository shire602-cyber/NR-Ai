import { describe, expect, it } from "vitest";
import {
  IMPORT_RECOVERY_REASON,
  KNOWN_VAT_OVERRIDE_REASONS,
  calculateVatWorkpaperTotals,
  isImportRecoveryRow,
  validateVatWorkpaperRow,
} from "../../server/services/firm-vat-workspace.service";

const wp = { periodStart: new Date("2026-07-01"), periodEnd: new Date("2026-09-30") };
const base = {
  vat201Box: null,
  emirate: null,
  taxableAmount: "0",
  vatAmount: "0",
  adjustmentAmount: "0",
  status: "approved",
};
const importRow = { ...base, rowCategory: "import", taxableAmount: "10000", vatAmount: "500" };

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

  it("a free-text reason no longer skips the 5% check; a listed reason does", () => {
    const row = {
      rowCategory: "standard_expense",
      taxableAmount: 1000,
      vatAmount: 300,
    } as never;
    expect(() =>
      validateVatWorkpaperRow(
        wp as never,
        { ...(row as object), vatOverrideReason: "trust me" } as never
      )
    ).toThrow();
    for (const reason of KNOWN_VAT_OVERRIDE_REASONS) {
      expect(() =>
        validateVatWorkpaperRow(
          wp as never,
          { ...(row as object), vatOverrideReason: reason } as never
        )
      ).not.toThrow();
    }
  });
});
