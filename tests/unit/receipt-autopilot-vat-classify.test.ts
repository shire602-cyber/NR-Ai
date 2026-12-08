import { describe, expect, it } from "vitest";
import {
  classifyCandidate,
  type AutopilotReceiptCandidate,
} from "../../scripts/ops/receipt-autopilot-vat-queries";

const base: AutopilotReceiptCandidate = {
  companyId: "c1",
  receiptId: "r1",
  entryId: "e1",
  date: "2026-03-10",
  merchant: "Palm Bistro",
  currency: "AED",
  ledgerBookedFils: 10000,
  vat201RecoverableFils: 10000,
  entrySource: "receipt",
  raw: { vatAmount: 100, currency: "AED", exchangeRate: 1, lines: null, baseCurrency: "AED" },
  periodLocked: false,
  vatReturnIds: [],
};

describe("T-597 classifyCandidate", () => {
  it("reports the overstated recoverable VAT and suggests a revision for an open period", () => {
    const row = classifyCandidate(base, {
      planned: { recoverableFils: 0, ruleLabel: "Entertainment" },
    });
    expect(row).toMatchObject({
      differenceFils: 10000,
      recoverableTodayFils: 0,
      ruleLabel: "Entertainment",
    });
    expect(row.suggestedAction).toContain("/api/receipts/:id/revise");
  });

  it("sends a declared return to the adviser and a locked period to the adviser", () => {
    const planned = { planned: { recoverableFils: 5000, ruleLabel: null } };
    const filed = classifyCandidate({ ...base, vatReturnIds: ["v1"] }, planned);
    expect(filed.inFiledVatReturn).toBe(true);
    expect(filed.differenceFils).toBe(5000);
    expect(filed.suggestedAction).toContain("adviser decision");
    expect(classifyCandidate({ ...base, periodLocked: true }, planned).suggestedAction).toContain(
      "locked"
    );
  });

  it("lists a receipt the ledger agrees on but the VAT 201 overclaims (no input-VAT account)", () => {
    const row = classifyCandidate(
      { ...base, ledgerBookedFils: 0 },
      { planned: { recoverableFils: 0, ruleLabel: null } }
    );
    expect(row.ledgerDifferenceFils).toBe(0);
    expect(row.differenceFils).toBe(10000);
    expect(row.suggestedAction).toContain("revise");
  });

  it("a legacy system entry never gets the revise action", () => {
    const row = classifyCandidate(
      { ...base, entrySource: "system" },
      { planned: { recoverableFils: 0, ruleLabel: null } }
    );
    expect(row.suggestedAction).toContain("legacy system entry");
    expect(row.suggestedAction).not.toContain("/api/receipts/:id/revise");
  });

  it("a receipt matching today's rules has no difference; a planner error is flagged, not guessed", () => {
    const same = classifyCandidate(base, { planned: { recoverableFils: 10000, ruleLabel: null } });
    expect(same.differenceFils).toBe(0);
    expect(same.ledgerDifferenceFils).toBe(0);
    const failed = classifyCandidate(base, { error: "account inactive" });
    expect(failed.differenceFils).toBeNull();
    expect(failed.plannerError).toBe("account inactive");
    expect(failed.suggestedAction).toContain("by hand");
  });
});
