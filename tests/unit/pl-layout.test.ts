import { describe, expect, it } from "vitest";
import {
  operatingExpenseLinesOf,
  plDisplayTotals,
} from "../../client/src/pages/financialStatementsLayout";

// T-683: with other income present the displayed rows must foot: revenue - cost of sales =
// gross profit and gross profit + other income - expenses below gross profit = net profit.
describe("P&L displayed totals (T-683)", () => {
  // API shape: legacy revenue includes other income, legacy expenses include cost of sales.
  const statement = {
    revenue: 100_000,
    costOfSales: 30_000,
    grossProfit: 70_000,
    otherIncome: 5_000,
    netProfit: 45_000,
  };
  const legacyRevenue = statement.revenue + statement.otherIncome;
  const legacyExpenses = 30_000 + 30_000;

  it("shows revenue alone (not revenue + other income) above gross profit", () => {
    const t = plDisplayTotals(statement, legacyRevenue, legacyExpenses, 45_000);
    expect(t.revenue).toBe(100_000);
    expect(t.revenue - t.costOfSales).toBe(t.grossProfit);
  });

  it("foots gross profit + other income - operating expenses to net profit", () => {
    const t = plDisplayTotals(statement, legacyRevenue, legacyExpenses, 45_000);
    expect(t.operatingExpenses).toBe(30_000);
    expect(t.grossProfit + t.otherIncome - t.operatingExpenses).toBe(t.netProfit);
  });

  it("falls back to the legacy totals without a kernel statement", () => {
    const t = plDisplayTotals(undefined, 80_000, 50_000, 30_000);
    expect(t.revenue).toBe(80_000);
    expect(t.operatingExpenses).toBe(50_000);
    expect(t.revenue - t.operatingExpenses).toBe(t.netProfit);
  });
});

// F15 N5: cost-of-sales accounts are listed once, not again under expenses.
describe("P&L expense grouping", () => {
  const exp = [
    { accountId: "a1", accountCode: "5005", amount: 40 },
    { accountId: "a2", accountCode: "5007", amount: 10 },
    { accountId: "a3", accountCode: "6010", amount: 25 },
  ];
  it("drops cost-of-sales accounts from the expenses list", () => {
    const rest = operatingExpenseLinesOf(exp, [
      { accountId: "a1", accountCode: "5005" },
      { accountId: "a2", accountCode: "5007" },
    ]);
    expect(rest.map((r) => r.accountCode)).toEqual(["6010"]);
    expect(rest.reduce((s, r) => s + r.amount, 0)).toBe(25);
  });
  it("keeps everything when there is no cost of sales", () => {
    expect(operatingExpenseLinesOf(exp, [])).toHaveLength(3);
    expect(operatingExpenseLinesOf(exp, undefined)).toHaveLength(3);
  });
});
