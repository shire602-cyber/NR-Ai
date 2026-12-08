import { describe, expect, it } from "vitest";
import { trendNetProfit } from "../../client/src/pages/dashboard/profitFigure";

describe("T-681 dashboard profit figure", () => {
  it("uses the server netProfit when other income exists (not revenue - expenses)", () => {
    const point = { revenue: 1000, expenses: 400, netProfit: 650 };
    expect(trendNetProfit(point)).toBe(650);
    expect(trendNetProfit(point)).not.toBe(point.revenue - point.expenses);
  });

  it("accepts netProfit as a numeric string and keeps a legitimate zero", () => {
    expect(trendNetProfit({ revenue: 10, expenses: 4, netProfit: "7.5" })).toBe(7.5);
    expect(trendNetProfit({ revenue: 10, expenses: 4, netProfit: 0 })).toBe(0);
  });

  it("falls back to revenue - expenses only when netProfit is absent", () => {
    expect(trendNetProfit({ revenue: 1000, expenses: 400 })).toBe(600);
    expect(trendNetProfit({ revenue: 1000, expenses: 400, netProfit: null })).toBe(600);
    expect(trendNetProfit({})).toBe(0);
    expect(trendNetProfit(undefined)).toBe(0);
  });
});
