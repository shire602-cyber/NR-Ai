import { describe, it, expect } from "vitest";
import {
  calculateVatWorkpaperTotals,
  rowsFromContribution,
} from "../../server/services/firm-vat-workspace.service";
import { purchaseDelta } from "../../server/tax/vat-boxes";

// T-695: the workpaper Box 13 must follow the engine's rule (computeVat201 posts the recoverable
// share of an import to Box 10, built by purchaseDelta) instead of mirroring 100% of Box 6 VAT.
function pulledRows(recoverableFils: number) {
  const boxes = purchaseDelta("import", 1_000_000, 50_000, recoverableFils);
  return rowsFromContribution({
    sourceType: "bill",
    sourceId: "b1",
    reference: "B-1",
    date: "2026-02-10",
    counterparty: "Customs",
    counterpartyTrn: null,
    emirate: null,
    boxes,
  }).map((r) => ({ ...r, status: "approved" as const })) as any[];
}

describe("T-695 import recoverable share", () => {
  it("partial recovery: Box 13 = engine Box 10 share, net payable = 50% of import VAT", () => {
    const totals = calculateVatWorkpaperTotals(pulledRows(25_000));
    expect(totals.box6ImportsVat).toBe(500);
    expect(totals.box10ReverseChargeVat).toBe(250);
    expect(totals.box13RecoverableTax).toBe(250);
    expect(totals.box14PayableTax).toBe(250);
  });

  it("nil recovery: nothing is mirrored", () => {
    const totals = calculateVatWorkpaperTotals(pulledRows(0));
    expect(totals.box13RecoverableTax).toBe(0);
    expect(totals.box14PayableTax).toBe(500);
  });

  it("full recovery still nets to nil", () => {
    const totals = calculateVatWorkpaperTotals(pulledRows(50_000));
    expect(totals.box13RecoverableTax).toBe(500);
    expect(totals.box14PayableTax).toBe(0);
  });

  it("a manual import row plus a preparer Box 10 row is not counted twice", () => {
    const totals = calculateVatWorkpaperTotals([
      {
        rowCategory: "import",
        vat201Box: "box6ImportsAmount",
        emirate: null,
        taxableAmount: 10000,
        vatAmount: 500,
        adjustmentAmount: 0,
        status: "approved",
      },
      {
        rowCategory: "reverse_charge_input",
        vat201Box: "box10ReverseChargeAmount",
        emirate: null,
        taxableAmount: 10000,
        vatAmount: 500,
        adjustmentAmount: 0,
        status: "approved",
      },
    ] as any);
    expect(totals.box13RecoverableTax).toBe(500);
    expect(totals.box14PayableTax).toBe(0);
  });

  it("mixed workpaper: a legacy import keeps the mirror next to a pulled partial-recovery import", () => {
    const legacy = {
      rowCategory: "import",
      vat201Box: "box6ImportsAmount",
      emirate: null,
      taxableAmount: 10000,
      vatAmount: 500,
      adjustmentAmount: 0,
      status: "approved",
      sourceMethod: "manual",
      sourceDocumentId: null,
    };
    const totals = calculateVatWorkpaperTotals([legacy, ...pulledRows(25_000)] as any);
    expect(totals.box6ImportsVat).toBe(1000);
    expect(totals.box10ReverseChargeVat).toBe(250);
    // Legacy 500 mirrored in full + pulled import's recoverable 250.
    expect(totals.box13RecoverableTax).toBe(750);
    expect(totals.box14PayableTax).toBe(250);
  });

  // The recovery row pairs with its import by existing; its status only zeroes its amount.
  it.each([
    ["draft", 25_000, "draft"],
    ["excluded", 25_000, "excluded"],
    ["nil-recovery and excluded", 0, "excluded"],
  ] as const)("%s recovery row: the import gets no mirror", (_label, recoverable, status) => {
    const rows = pulledRows(recoverable).map((r: any) =>
      r.rowCategory === "reverse_charge_input" ? { ...r, status } : r
    );
    const totals = calculateVatWorkpaperTotals(rows);
    expect(totals.box6ImportsVat).toBe(500);
    expect(totals.box10ReverseChargeVat).toBe(0);
    expect(totals.box13RecoverableTax).toBe(0);
    expect(totals.box14PayableTax).toBe(500);
  });
});
