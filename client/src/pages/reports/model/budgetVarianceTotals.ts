// T-584: budget variance totals on one sign basis. The server's per-line `totals.variance`
// is already signed so positive = favourable (income above budget, expense below budget),
// so the report total is the sum of those signed values, never actual minus budget.
import type { VarianceLine } from "./reportTypes";

export interface BudgetVarianceTotals {
  budgetTotal: number;
  actualTotal: number;
  /** Sum of signed line variances; positive = favourable (under budget overall). */
  variance: number;
  variancePercent: number;
  /** Budget moved by the signed variance; favourable when it increases over budgetTotal. */
  varianceAdjustedActual: number;
}

export function computeBudgetVarianceTotals(
  lines: ReadonlyArray<Pick<VarianceLine, "totals">>
): BudgetVarianceTotals {
  const budgetTotal = lines.reduce((sum, line) => sum + line.totals.budget, 0);
  const actualTotal = lines.reduce((sum, line) => sum + line.totals.actual, 0);
  const variance = lines.reduce((sum, line) => sum + line.totals.variance, 0);
  return {
    budgetTotal,
    actualTotal,
    variance,
    variancePercent: budgetTotal !== 0 ? (variance / budgetTotal) * 100 : 0,
    varianceAdjustedActual: budgetTotal + variance,
  };
}
