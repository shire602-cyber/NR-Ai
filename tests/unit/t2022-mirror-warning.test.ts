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
const imp = (vat: string, over: Record<string, unknown> = {}) => ({
  ...base,
  rowCategory: "import",
  taxableAmount: "10000",
  vatAmount: vat,
  ...over,
});
const rec = (vat: string) => ({
  ...base,
  rowCategory: "import_recovery",
  taxableAmount: "6000",
  vatAmount: vat,
});
const box7 = (vat: string, over: Record<string, unknown> = {}) => ({
  ...base,
  rowCategory: "import_adjustment",
  vatAmount: vat,
  ...over,
});
const generated = (over: Record<string, unknown>) => ({
  sourceMethod: "generated",
  sourceDocumentId: doc,
  ...over,
});
const code = (rows: unknown[]) => importRecoveryMirrorWarning(rows as never)?.code ?? null;

describe("T-2022 mirror-off warning counts every mirrored Box 6/7 contribution", () => {
  it("a single import with an explicit row: no warning", () => {
    expect(code([imp("500"), rec("300")])).toBeNull();
  });

  it("an import plus a Box 7 import_adjustment with an explicit row warns", () => {
    expect(code([imp("500"), box7("50"), rec("300")])).toBe("IMPORT_RECOVERY_MIRROR_OFF");
  });

  it("a manual_adjustment on Box 6/7 counts as a contribution", () => {
    const adj = {
      ...base,
      rowCategory: "manual_adjustment",
      vat201Box: "box7ImportsAdjVat",
      adjustmentAmount: "40",
    };
    expect(code([imp("500"), adj, rec("300")])).toBe("IMPORT_RECOVERY_MIRROR_OFF");
    expect(code([adj, rec("300")])).toBeNull();
  });

  it("a pulled import with no approved partner of its own counts as unpaired", () => {
    // Generated import for another document: its recovery partner does not exist, so the mirror
    // would have covered it. With a manual import and an explicit row there are two contributions.
    expect(code([imp("500", generated({})), imp("400"), rec("600")])).toBe(
      "IMPORT_RECOVERY_MIRROR_OFF"
    );
  });

  it("a paired pulled import (generated partner) is not a mirrored contribution", () => {
    const partner = {
      ...base,
      rowCategory: "reverse_charge_input",
      vatAmount: "500",
      ...generated({}),
    };
    expect(code([imp("500", generated({})), partner, imp("400"), rec("300")])).toBeNull();
  });

  it("no warning without an approved explicit row, or with a zero-VAT second row", () => {
    expect(code([imp("500"), box7("50")])).toBeNull();
    expect(code([imp("500"), box7("50"), { ...rec("300"), status: "draft" }])).toBeNull();
    expect(code([imp("500"), box7("0"), rec("300")])).toBeNull();
  });
});

describe("T-2022 a generated import_adjustment of a paired document is paired in totals and cap", () => {
  const pulled = imp("500", generated({}));
  const partner = {
    ...base,
    rowCategory: "reverse_charge_input",
    taxableAmount: "10000",
    vatAmount: "500",
    ...generated({}),
  };
  const adjustment = box7("50", generated({}));

  it("totals: Box 7 counts, but the paired adjustment is not mirrored into Box 13", () => {
    const totals = calculateVatWorkpaperTotals([pulled, partner, adjustment] as never);
    expect(totals.box7ImportsAdjVat).toBe(50);
    expect(totals.box13RecoverableTax).toBe(500);
  });

  it("an unpaired import_adjustment is still mirrored", () => {
    const totals = calculateVatWorkpaperTotals([imp("500"), box7("50")] as never);
    expect(totals.box13RecoverableTax).toBe(550);
  });

  it("cap: the same paired adjustment is no headroom for a manual recovery", () => {
    expect(() =>
      assertImportRecoveryWithinImportVat([pulled, partner, adjustment, rec("20")] as never)
    ).toThrow();
  });
});

describe("T-2022 cap error invoice number fallback", () => {
  it("uses the paired import's invoice number when the partner has none", () => {
    const rows = [
      imp("500", generated({ invoiceNumber: "IMP-1" })),
      { ...base, rowCategory: "reverse_charge_input", vatAmount: "600", ...generated({}) },
    ];
    try {
      assertImportRecoveryWithinImportVat(rows as never);
      throw new Error("expected throw");
    } catch (err) {
      const e = err as { code?: string; details?: { invoiceNumber?: string | null } };
      expect(e.code).toBe("IMPORT_RECOVERY_EXCEEDS_IMPORT_VAT");
      expect((err as Error).message).toContain("IMP-1");
    }
  });
});
