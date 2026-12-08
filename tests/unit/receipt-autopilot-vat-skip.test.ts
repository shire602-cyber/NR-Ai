// T-775: the read-only T-597 audit skips receipts the VAT 201 does not count as plain input VAT,
// by the engine's own helpers (isEliminatedTrn, purchaseKindFor), so it does not over-report.
import { describe, expect, it } from "vitest";
import {
  skipReasonOn201,
  type AutopilotReceiptCandidate,
} from "../../scripts/ops/receipt-autopilot-vat-queries";
import { groupEliminationTrns } from "../../server/tax/vat-engine";

const cand = (raw: Partial<AutopilotReceiptCandidate["raw"]> = {}): AutopilotReceiptCandidate => ({
  companyId: "c1",
  receiptId: "r1",
  entryId: "e1",
  date: "2026-03-10",
  merchant: "Palm Bistro",
  currency: "AED",
  ledgerBookedFils: 10000,
  vat201RecoverableFils: 0,
  entrySource: "receipt",
  raw: {
    vatAmount: 100,
    currency: "AED",
    exchangeRate: 1,
    lines: null,
    baseCurrency: "AED",
    supplierTrn: "100200000000003",
    reverseCharge: false,
    ...raw,
  },
  periodLocked: false,
  vatReturnIds: [],
});

describe("T-775 skipReasonOn201", () => {
  it("audits an ordinary receipt", async () => {
    expect(await skipReasonOn201(cand(), new Set())).toBeNull();
  });

  it("skips a receipt whose supplier TRN the VAT group eliminates (trimmed, as the engine does)", async () => {
    const trns = groupEliminationTrns({ groupTrn: "100999999999999" }, [
      { trn_vat_number: " 100200000000003 " },
      { trn_vat_number: null },
    ]);
    expect(await skipReasonOn201(cand(), trns)).toBe("intraGroup");
    expect(await skipReasonOn201(cand({ supplierTrn: "100999999999999" }), trns)).toBe(
      "intraGroup"
    );
    expect(await skipReasonOn201(cand({ supplierTrn: "100555555555555" }), trns)).toBeNull();
    expect(await skipReasonOn201(cand({ supplierTrn: null }), trns)).toBeNull();
  });

  it("skips reverse-charge and zero-VAT (not reportable) receipts", async () => {
    expect(await skipReasonOn201(cand({ reverseCharge: true }), new Set())).toBe(
      "notStandardInput"
    );
    expect(await skipReasonOn201(cand({ vatAmount: 0 }), new Set())).toBe("notStandardInput");
  });
});
