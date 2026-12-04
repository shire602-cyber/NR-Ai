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

describe("advanceRunDate monthEndSticky (journal templates, T-453)", () => {
  const sticky = { monthEndSticky: true };
  const chain = (start: string, freq: string, n: number) => {
    const out = [start];
    for (let i = 0; i < n; i++) out.push(advanceRunDate(out[i], freq, sticky) as string);
    return out;
  };

  it("monthly from 31 Jan runs 28 Feb, 31 Mar, 30 Apr, 31 May", () => {
    expect(chain("2031-01-31", "monthly", 4)).toEqual([
      "2031-01-31",
      "2031-02-28",
      "2031-03-31",
      "2031-04-30",
      "2031-05-31",
    ]);
  });

  it("quarterly from 30 Nov runs 28 Feb, 31 May (month end follows month end)", () => {
    expect(chain("2030-11-30", "quarterly", 2)).toEqual(["2030-11-30", "2031-02-28", "2031-05-31"]);
  });

  it("a 30th that is not a month end clamps once, then follows month ends (known ambiguity)", () => {
    expect(chain("2031-01-30", "monthly", 3)).toEqual([
      "2031-01-30",
      "2031-02-28",
      "2031-03-31",
      "2031-04-30",
    ]);
  });

  it("mid-month days are untouched", () => {
    expect(chain("2031-01-15", "monthly", 3)).toEqual([
      "2031-01-15",
      "2031-02-15",
      "2031-03-15",
      "2031-04-15",
    ]);
  });

  it("leap February end is the sticky target", () => {
    expect(advanceRunDate("2032-01-31", "monthly", sticky)).toBe("2032-02-29");
    expect(advanceRunDate("2032-02-29", "monthly", sticky)).toBe("2032-03-31");
  });

  it("other frequencies are unchanged", () => {
    expect(advanceRunDate("2031-01-31", "weekly", sticky)).toBe("2031-02-07");
    expect(advanceRunDate("2031-02-28", "yearly", sticky)).toBe("2032-02-29");
    expect(advanceRunDate("2031-12-31", "semiannual", sticky)).toBe("2032-06-30");
    expect(advanceRunDate("2031-01-31", "none", sticky)).toBeNull();
  });

  it("without the option the clamped behaviour is exactly as before", () => {
    expect(advanceRunDate("2031-02-28", "monthly")).toBe("2031-03-28");
  });
});
