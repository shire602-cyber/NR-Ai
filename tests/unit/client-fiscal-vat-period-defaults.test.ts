import { describe, it, expect, vi } from "vitest";
import { format } from "date-fns";
import {
  fiscalYearContaining,
  fiscalYearToDate,
  lastEndedFiscalYear,
} from "../../client/src/lib/fiscal-year";
import {
  uaeQuarterBounds,
  uaeTodayAsLocalDate,
  uaeVatPeriodBounds,
} from "../../client/src/lib/uae-calendar";
import { periodContaining } from "../../server/tax/vat-periods";

// 20:30Z on 31 March is 00:30 on 1 April in Dubai (UTC+4); holds in any process TZ.
const INSTANT = new Date("2026-03-31T20:30:00Z");

function at<T>(fn: () => T): T {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(INSTANT);
    return fn();
  } finally {
    vi.useRealTimers();
  }
}

const iso = (b: { start: Date; end: Date }) => [
  format(b.start, "yyyy-MM-dd"),
  format(b.end, "yyyy-MM-dd"),
];

describe("fiscal-year defaults follow the Dubai day", () => {
  it("April fiscal year resolves FY 2026-04-01..2027-03-31 and YTD ends 2026-04-01", () => {
    at(() => {
      // The exact calls Budgets / CorporateTax / FinancialStatements make.
      const fy = fiscalYearContaining(4, uaeTodayAsLocalDate());
      expect([fy.start, fy.end]).toEqual(["2026-04-01", "2027-03-31"]);
      expect(fiscalYearToDate(4, uaeTodayAsLocalDate())).toEqual({
        startDate: "2026-04-01",
        endDate: "2026-04-01",
      });
      // The library defaults agree, so any caller omitting the argument is also on the Dubai day.
      expect(fiscalYearContaining(4).start).toBe("2026-04-01");
      expect(fiscalYearToDate(4)).toEqual({ startDate: "2026-04-01", endDate: "2026-04-01" });
      expect(lastEndedFiscalYear(4).end).toBe("2026-03-31");
    });
  });
});

describe("uaeVatPeriodBounds", () => {
  it("start month 1 matches the calendar quarters", () => {
    for (const day of ["2026-01-01", "2026-03-31", "2026-04-01", "2026-08-15", "2026-12-31"]) {
      expect(iso(uaeVatPeriodBounds(1, "Quarterly", day))).toEqual(iso(uaeQuarterBounds(day)));
    }
    expect(iso(uaeVatPeriodBounds(null, null, "2026-05-10"))).toEqual(["2026-04-01", "2026-06-30"]);
  });

  it("staggered start month 2: Feb-Apr / May-Jul / Aug-Oct / Nov-Jan", () => {
    expect(iso(uaeVatPeriodBounds(2, "Quarterly", "2026-03-15"))).toEqual([
      "2026-02-01",
      "2026-04-30",
    ]);
    expect(iso(uaeVatPeriodBounds(2, "Quarterly", "2026-05-01"))).toEqual([
      "2026-05-01",
      "2026-07-31",
    ]);
    expect(iso(uaeVatPeriodBounds(2, "Quarterly", "2026-10-31"))).toEqual([
      "2026-08-01",
      "2026-10-31",
    ]);
    // Year wrap, from both sides of the new year.
    expect(iso(uaeVatPeriodBounds(2, "Quarterly", "2026-11-01"))).toEqual([
      "2026-11-01",
      "2027-01-31",
    ]);
    expect(iso(uaeVatPeriodBounds(2, "Quarterly", "2026-12-31"))).toEqual([
      "2026-11-01",
      "2027-01-31",
    ]);
    expect(iso(uaeVatPeriodBounds(2, "Quarterly", "2027-01-15"))).toEqual([
      "2026-11-01",
      "2027-01-31",
    ]);
    expect(iso(uaeVatPeriodBounds(2, "Quarterly", "2027-02-01"))).toEqual([
      "2027-02-01",
      "2027-04-30",
    ]);
  });

  it("monthly frequency gives the month; annual falls back to quarterly like the server", () => {
    expect(iso(uaeVatPeriodBounds(3, "Monthly", "2026-02-10"))).toEqual([
      "2026-02-01",
      "2026-02-28",
    ]);
    expect(iso(uaeVatPeriodBounds(2, "Annually", "2026-03-15"))).toEqual([
      "2026-02-01",
      "2026-04-30",
    ]);
  });

  it("agrees with the server's periodContaining for every start month and day", () => {
    for (let startMonth = 1; startMonth <= 12; startMonth++) {
      for (let m = 1; m <= 12; m++) {
        for (const d of ["01", "15", "28"]) {
          const day = `2026-${String(m).padStart(2, "0")}-${d}`;
          const server = periodContaining(day, "quarterly", startMonth);
          expect(iso(uaeVatPeriodBounds(startMonth, "Quarterly", day))).toEqual([
            server.from,
            server.to,
          ]);
        }
      }
    }
  });

  it("uses the Dubai day at the UTC boundary (default argument)", () => {
    // 20:30Z on 31 Mar is 1 Apr in Dubai: Feb-start moves nothing, Apr-start opens a new period.
    at(() => {
      expect(iso(uaeVatPeriodBounds(2, "Quarterly"))).toEqual(["2026-02-01", "2026-04-30"]);
      expect(iso(uaeVatPeriodBounds(4, "Quarterly"))).toEqual(["2026-04-01", "2026-06-30"]);
      expect(iso(uaeVatPeriodBounds(1, "Monthly"))).toEqual(["2026-04-01", "2026-04-30"]);
    });
  });
});
