import { describe, expect, it } from "vitest";
import { computeBurnAndRunway } from "../../server/services/dashboard-stats.service";

const m = (revenue: number, expenses: number) => ({ revenue, expenses });
const CURRENT = m(0, 50);

describe("computeBurnAndRunway", () => {
  it("uses the single active completed month, not a zero-diluted average", () => {
    const r = computeBurnAndRunway(
      [m(0, 0), m(0, 0), m(0, 0), m(0, 0), m(900, 600), CURRENT],
      1200
    );
    expect(r.monthlyBurnRate).toBe(600);
    expect(r.cashRunway).toBe(2);
  });

  it("ignores leading empty months", () => {
    const r = computeBurnAndRunway(
      [m(0, 0), m(0, 0), m(0, 0), m(0, 700), m(0, 600), CURRENT],
      1300
    );
    expect(r.monthlyBurnRate).toBe(650);
    expect(r.cashRunway).toBe(2);
  });

  it("returns null runway when cash is zero or negative", () => {
    expect(
      computeBurnAndRunway([m(0, 0), m(0, 0), m(0, 0), m(0, 300), m(0, 300), CURRENT], 0).cashRunway
    ).toBeNull();
    const neg = computeBurnAndRunway(
      [m(0, 0), m(0, 0), m(0, 0), m(0, 300), m(0, 300), CURRENT],
      -500
    );
    expect(neg.monthlyBurnRate).toBe(300);
    expect(neg.cashRunway).toBeNull();
  });

  it("gives burn 0 and null runway for an all-zero history", () => {
    const r = computeBurnAndRunway([m(0, 0), m(0, 0), m(0, 0), m(0, 0), m(0, 0), m(0, 40)], 1000);
    expect(r).toEqual({ monthlyBurnRate: 0, cashRunway: null });
  });

  it("matches the old formula for a full three-month history", () => {
    const trends = [m(1, 1), m(5, 100), m(5, 200), m(5, 300), m(5, 400), CURRENT];
    const r = computeBurnAndRunway(trends, 1000);
    expect(r.monthlyBurnRate).toBe(300);
    expect(r.cashRunway).toBe(3.3);
  });
});
