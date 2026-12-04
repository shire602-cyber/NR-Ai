import { describe, expect, it } from "vitest";
import { ctFilingWindow } from "../../client/src/lib/ct-filing-window";

describe("ctFilingWindow (T-290)", () => {
  it("cannot file while the period is still open", () => {
    expect(ctFilingWindow("2026-12-31T00:00:00.000Z", "2026-06-15")).toEqual({
      canFile: false,
      earliest: "2027-01-01",
    });
  });

  it("cannot file on the day the period ends", () => {
    const w = ctFilingWindow("2026-12-31T00:00:00.000Z", "2026-12-31");
    expect(w.canFile).toBe(false);
    expect(w.earliest).toBe("2027-01-01");
  });

  it("can file from the day after the period ends", () => {
    expect(ctFilingWindow("2026-12-31T00:00:00.000Z", "2027-01-01")).toEqual({
      canFile: true,
      earliest: "2027-01-01",
    });
    expect(ctFilingWindow("2026-12-31", "2027-03-01").canFile).toBe(true);
  });
});
