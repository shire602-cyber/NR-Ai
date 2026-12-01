import { describe, expect, it } from "vitest";
import { reportingRequired } from "../../server/services/einvoice/tracks";

// MD 197/2026 Art 2: a verified same-VAT-group supply is excluded; anything else fails closed.
const buyers = [
  { name: "b2b", args: { buyerType: "business" as const } },
  { name: "b2g", args: { buyerType: "government" as const } },
  { name: "consumer", args: { buyerType: "consumer" as const } },
];

describe("reportingRequired intra-VAT-group exclusion", () => {
  it("verified same-group supply is not reportable", () => {
    for (const b of buyers) {
      expect(
        reportingRequired({ ...b.args, intraGroup: { sameGroup: true, verified: true } })
      ).toBe(false);
    }
    expect(
      reportingRequired({
        customerTrn: "100123456700003",
        intraGroup: { sameGroup: true, verified: true },
      })
    ).toBe(false);
  });

  it.each([
    ["absent", undefined],
    ["null", null],
    ["unverified", { sameGroup: true, verified: false }],
    ["not same group", { sameGroup: false, verified: true }],
    ["neither", { sameGroup: false, verified: false }],
    ["malformed strings", { sameGroup: "true", verified: "true" }],
    ["malformed partial", { sameGroup: true }],
    ["malformed empty", {}],
  ])("%s leaves the result unchanged", (_n, intraGroup) => {
    for (const b of buyers) {
      const base = reportingRequired({ ...b.args });
      expect(reportingRequired({ ...b.args, intraGroup: intraGroup as never })).toBe(base);
    }
    expect(reportingRequired({ buyerType: "business", intraGroup: intraGroup as never })).toBe(
      true
    );
    expect(reportingRequired({ buyerType: "government", intraGroup: intraGroup as never })).toBe(
      true
    );
    expect(reportingRequired({ buyerType: "consumer", intraGroup: intraGroup as never })).toBe(
      false
    );
    // Legacy fallback: no buyerType, identified by TRN or endpoint.
    expect(
      reportingRequired({ customerTrn: "100123456700003", intraGroup: intraGroup as never })
    ).toBe(true);
    expect(reportingRequired({ hasBuyerEndpoint: true, intraGroup: intraGroup as never })).toBe(
      true
    );
    // Company scope still applies.
    expect(
      reportingRequired({
        buyerType: "business",
        companyScope: "b2g",
        intraGroup: intraGroup as never,
      })
    ).toBe(false);
    expect(
      reportingRequired({
        buyerType: "business",
        companyScope: "b2b",
        intraGroup: intraGroup as never,
      })
    ).toBe(true);
  });

  it("mandateApplies false stays false", () => {
    expect(reportingRequired({ buyerType: "business", mandateApplies: false })).toBe(false);
    expect(
      reportingRequired({
        buyerType: "business",
        mandateApplies: false,
        intraGroup: { sameGroup: false, verified: false },
      })
    ).toBe(false);
  });
});
