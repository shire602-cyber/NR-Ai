import { describe, expect, it } from "vitest";
import { computeBudgetVarianceTotals } from "../../client/src/pages/reports/model/budgetVarianceTotals";

const line = (budget: number, actual: number, variance: number) => ({
  totals: { budget, actual, variance },
});

describe("T-584 budget variance totals", () => {
  it("nets an income and an expense line on the signed favourable basis", () => {
    const totals = computeBudgetVarianceTotals([
      line(100_000, 120_000, 20_000), // income above budget: favourable
      line(80_000, 70_000, 10_000), // expense below budget: favourable
    ]);
    expect(totals.variance).toBe(30_000);
    expect(totals.variance >= 0).toBe(true); // badge: under budget (favourable)
    expect(totals.varianceAdjustedActual - totals.budgetTotal).toBe(30_000);
    expect(totals.variancePercent).toBeCloseTo((30_000 / 180_000) * 100);
  });

  it("reports unfavourable when expense overspend exceeds income gain", () => {
    const totals = computeBudgetVarianceTotals([
      line(100_000, 105_000, 5_000),
      line(80_000, 95_000, -15_000),
    ]);
    expect(totals.variance).toBe(-10_000);
  });

  it("handles no lines", () => {
    expect(computeBudgetVarianceTotals([]).variance).toBe(0);
  });
});
