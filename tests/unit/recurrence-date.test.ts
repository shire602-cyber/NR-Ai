import { describe, expect, it } from "vitest";
import { advanceRunDate } from "../../shared/recurrence-date";

describe("advanceRunDate clamps to the month end", () => {
  it.each([
    ["2031-01-31", "monthly", "2031-02-28"],
    ["2032-01-31", "monthly", "2032-02-29"],
    ["2031-03-31", "monthly", "2031-04-30"],
    ["2031-01-30", "quarterly", "2031-04-30"],
    ["2032-02-29", "yearly", "2033-02-28"],
    ["2031-01-31", "weekly", "2031-02-07"],
    ["2031-12-31", "monthly", "2032-01-31"],
  ])("%s %s -> %s", (from, freq, to) => {
    expect(advanceRunDate(from, freq)).toBe(to);
  });

  it("returns null for an unknown frequency", () => {
    expect(advanceRunDate("2031-01-31", "none")).toBeNull();
  });
});
