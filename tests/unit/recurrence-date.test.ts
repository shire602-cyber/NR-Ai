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

describe("advanceRunDate anchorDay (journal templates, T-453)", () => {
  const chain = (start: string, freq: string, anchorDay: number, n: number) => {
    const out = [start];
    for (let i = 0; i < n; i++) out.push(advanceRunDate(out[i], freq, { anchorDay }) as string);
    return out;
  };

  it("monthly anchor 31 runs 28 Feb, 31 Mar, 30 Apr, 31 May", () => {
    expect(chain("2026-01-31", "monthly", 31, 4)).toEqual([
      "2026-01-31",
      "2026-02-28",
      "2026-03-31",
      "2026-04-30",
      "2026-05-31",
    ]);
  });

  it("monthly anchor 30 runs 28 Feb, 30 Mar", () => {
    expect(chain("2026-01-30", "monthly", 30, 2)).toEqual([
      "2026-01-30",
      "2026-02-28",
      "2026-03-30",
    ]);
  });

  it("monthly anchor 29 clamps in a common year and holds in a leap year", () => {
    expect(chain("2026-01-29", "monthly", 29, 2)).toEqual([
      "2026-01-29",
      "2026-02-28",
      "2026-03-29",
    ]);
    expect(chain("2028-01-29", "monthly", 29, 2)).toEqual([
      "2028-01-29",
      "2028-02-29",
      "2028-03-29",
    ]);
  });

  it("monthly anchor 28 never moves", () => {
    expect(chain("2026-01-28", "monthly", 28, 3)).toEqual([
      "2026-01-28",
      "2026-02-28",
      "2026-03-28",
      "2026-04-28",
    ]);
  });

  it("leap February: anchor 31 lands on the 29th, then back on the 31st", () => {
    expect(chain("2028-01-31", "monthly", 31, 2)).toEqual([
      "2028-01-31",
      "2028-02-29",
      "2028-03-31",
    ]);
  });

  it("quarterly anchors clamp to each target month", () => {
    expect(chain("2025-11-30", "quarterly", 30, 3)).toEqual([
      "2025-11-30",
      "2026-02-28",
      "2026-05-30",
      "2026-08-30",
    ]);
    expect(chain("2025-11-29", "quarterly", 29, 1)).toEqual(["2025-11-29", "2026-02-28"]);
    expect(chain("2027-11-29", "quarterly", 29, 1)).toEqual(["2027-11-29", "2028-02-29"]);
    expect(chain("2025-12-31", "quarterly", 31, 2)).toEqual([
      "2025-12-31",
      "2026-03-31",
      "2026-06-30",
    ]);
  });

  it("other frequencies are unchanged by an anchor", () => {
    expect(advanceRunDate("2026-01-31", "weekly", { anchorDay: 31 })).toBe("2026-02-07");
    expect(advanceRunDate("2026-02-28", "yearly", { anchorDay: 29 })).toBe("2027-02-28");
    expect(advanceRunDate("2028-02-29", "yearly", { anchorDay: 29 })).toBe("2029-02-28");
    expect(advanceRunDate("2026-12-31", "semiannual", { anchorDay: 31 })).toBe("2027-06-30");
    expect(advanceRunDate("2026-01-31", "none", { anchorDay: 31 })).toBeNull();
  });

  it("the anchor is ignored when iso is not the last day of its month", () => {
    // A user-moved date (15 Mar) is never pulled back to the old 31st anchor.
    expect(advanceRunDate("2026-03-15", "monthly", { anchorDay: 31 })).toBe("2026-04-15");
    expect(advanceRunDate("2026-02-27", "monthly", { anchorDay: 31 })).toBe("2026-03-27");
    expect(advanceRunDate("2026-04-29", "quarterly", { anchorDay: 31 })).toBe("2026-07-29");
  });

  it("the anchor is ignored when anchorDay is not above the day of iso", () => {
    expect(advanceRunDate("2026-04-30", "monthly", { anchorDay: 30 })).toBe("2026-05-30");
    expect(advanceRunDate("2026-04-30", "monthly", { anchorDay: 15 })).toBe("2026-05-30");
    expect(advanceRunDate("2026-01-31", "monthly", { anchorDay: 10 })).toBe("2026-02-28");
  });

  it("without an anchor the clamped behaviour is exactly as before", () => {
    expect(advanceRunDate("2026-02-28", "monthly")).toBe("2026-03-28");
    expect(advanceRunDate("2026-02-28", "monthly", {})).toBe("2026-03-28");
  });
});
