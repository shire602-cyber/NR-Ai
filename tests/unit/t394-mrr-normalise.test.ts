import { describe, expect, it } from "vitest";
import { cycleMonths, normaliseMrr, normaliseMrrFils } from "../../server/services/firm/mrr";

describe("T-394 MRR billing-cycle normalisation", () => {
  it("maps cycles to months, excluding one-off and unknown", () => {
    expect(cycleMonths("monthly")).toBe(1);
    expect(cycleMonths(null)).toBe(1);
    expect(cycleMonths("quarterly")).toBe(3);
    expect(cycleMonths("semi-annual")).toBe(6);
    expect(cycleMonths("annually")).toBe(12);
    expect(cycleMonths("one_off")).toBeNull();
    expect(cycleMonths("fixed")).toBeNull();
    expect(cycleMonths("weird")).toBeNull();
  });

  it("monthly 1000 + quarterly 3000 + annual 12000 + one-off 5000 = 3000.00", () => {
    expect(
      normaliseMrr([
        { fee: 1000, billingCycle: "monthly" },
        { fee: 3000, billingCycle: "quarterly" },
        { fee: 12000, billingCycle: "annually" },
        { fee: 5000, billingCycle: "one_off" },
      ])
    ).toBe(3000);
  });

  it("semi-annual divides by 6; null/zero/negative/invalid fees add nothing", () => {
    expect(normaliseMrr([{ fee: 6000, billingCycle: "semi_annual" }])).toBe(1000);
    expect(
      normaliseMrr([
        { fee: null, billingCycle: "monthly" },
        { fee: 0, billingCycle: "monthly" },
        { fee: -5, billingCycle: "monthly" },
        { fee: "abc", billingCycle: "monthly" },
      ])
    ).toBe(0);
  });

  it("rounds half-up once on the total, not per row", () => {
    // 0.01 quarterly = 1 fil / 3 each. Three rows: exact total 1 fil. Per-row rounding gives 0.
    const rows = Array.from({ length: 3 }, () => ({ fee: 0.01, billingCycle: "quarterly" }));
    expect(normaliseMrrFils(rows)).toBe(1);
    // 0.06 annually = 0.5 fil: half-up -> 1 fil.
    expect(normaliseMrrFils([{ fee: 0.06, billingCycle: "annually" }])).toBe(1);
    expect(normaliseMrrFils([{ fee: 0.05, billingCycle: "annually" }])).toBe(0);
  });
});
