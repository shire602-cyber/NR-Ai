/** T-340: legacy "year" report presets follow the company's fiscal year. */
import { describe, expect, it } from "vitest";
import { cashFlowYearLookbackStart, legacyPeriodWindow } from "../../server/reporting/dates";

describe("legacyPeriodWindow", () => {
  it("April fiscal year as of 2026-06-15 is 2026-04-01..2027-03-31", () => {
    expect(legacyPeriodWindow("year", "2026-06-15", 4)).toEqual({
      from: "2026-04-01",
      to: "2027-03-31",
    });
  });
  it("April fiscal year before the start month falls in the prior fiscal year", () => {
    expect(legacyPeriodWindow("year", "2026-02-10", 4)).toEqual({
      from: "2025-04-01",
      to: "2026-03-31",
    });
  });
  it("January start stays the calendar year", () => {
    expect(legacyPeriodWindow("year", "2026-06-15", 1)).toEqual({
      from: "2026-01-01",
      to: "2026-12-31",
    });
    expect(legacyPeriodWindow("year", "2026-06-15")).toEqual({
      from: "2026-01-01",
      to: "2026-12-31",
    });
  });
  it("month and quarter stay calendar", () => {
    expect(legacyPeriodWindow("month", "2026-06-15", 4)).toEqual({
      from: "2026-06-01",
      to: "2026-06-30",
    });
    expect(legacyPeriodWindow("quarter", "2026-06-15", 4)).toEqual({
      from: "2026-04-01",
      to: "2026-06-30",
    });
  });
});

describe("cashFlowYearLookbackStart", () => {
  it("is two fiscal years back", () => {
    expect(cashFlowYearLookbackStart("2026-06-15", 1)).toBe("2024-01-01");
    expect(cashFlowYearLookbackStart("2026-06-15", 4)).toBe("2024-04-01");
  });
});
