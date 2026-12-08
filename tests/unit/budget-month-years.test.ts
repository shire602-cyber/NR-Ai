import { describe, expect, it } from "vitest";
import {
  budgetLineFilsInRange,
  planMonthKeysByColumn,
} from "../../server/services/budget-variance.service";

// T-674: cost-centre budget months were all placed in the plan's start year.
const octPlan = { start_date: "2026-10-01", end_date: "2027-09-30" };
const line = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

describe("T-674 budget month years", () => {
  it("a plan starting in October puts oct..dec in 2026 and jan..sep in 2027", () => {
    const keys = planMonthKeysByColumn(octPlan.start_date, octPlan.end_date);
    expect(keys.get("oct")).toBe("2026-10");
    expect(keys.get("dec")).toBe("2026-12");
    expect(keys.get("jan")).toBe("2027-01");
    expect(keys.get("sep")).toBe("2027-09");
    expect(keys.size).toBe(12);
  });

  it("a range inside 2027 picks jan..sep columns, not oct..dec", () => {
    // 2027-01..2027-03 = jan+feb+mar = 6 AED
    expect(budgetLineFilsInRange(line, octPlan, { from: "2027-01-01", to: "2027-03-31" })).toBe(
      600
    );
  });

  it("a range inside 2026 picks oct..dec", () => {
    expect(budgetLineFilsInRange(line, octPlan, { from: "2026-10-01", to: "2026-12-31" })).toBe(
      3300
    );
  });

  it("no range sums the whole plan; a calendar-year plan is unchanged", () => {
    expect(budgetLineFilsInRange(line, octPlan)).toBe(7800);
    const cal = { start_date: new Date("2026-01-01T00:00:00Z"), end_date: "2026-12-31" };
    expect(budgetLineFilsInRange(line, cal, { from: "2026-02-01", to: "2026-03-31" })).toBe(500);
  });
});
