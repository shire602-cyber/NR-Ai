/** "Annually" companies file quarterly: the compliance calendar must show the filing periods. */
import { describe, expect, it } from "vitest";
import {
  ctPeriodsDueInYear,
  normalizeVatFrequency,
  vatPeriodsDueInYear,
} from "../../server/services/corporate-tax/deadlines";
import { detectFilingPeriod } from "../../server/services/vat-autopilot.service";
import { vatDueDate } from "../../server/tax/vat-periods";

describe("compliance calendar VAT deadlines for 'Annually' companies", () => {
  it("maps Annually and unset to quarterly, like the filing route", () => {
    expect(normalizeVatFrequency("Annually")).toBe("quarterly");
    expect(normalizeVatFrequency("annual")).toBe("quarterly");
    expect(normalizeVatFrequency(null)).toBe("quarterly");
    expect(normalizeVatFrequency("Monthly")).toBe("monthly");
  });

  it("gives four quarterly periods due at period end + 28 days", () => {
    const freq = normalizeVatFrequency("Annually");
    const periods = vatPeriodsDueInYear(freq, 1, 2026);
    expect(periods.map((p) => p.periodEnd)).toEqual([
      "2025-12-31",
      "2026-03-31",
      "2026-06-30",
      "2026-09-30",
    ]);
    for (const p of periods) expect(p.dueDate).toBe(vatDueDate(p.periodEnd));
    expect(periods[1]).toEqual({
      periodStart: "2026-01-01",
      periodEnd: "2026-03-31",
      dueDate: "2026-04-28",
    });
  });

  it("matches the period the VAT workspace shows as fileable", () => {
    for (const startMonth of [1, 2, 3]) {
      const filing = detectFilingPeriod("quarterly", startMonth, new Date("2026-07-10T08:00:00Z"));
      const calendar = vatPeriodsDueInYear(normalizeVatFrequency("Annually"), startMonth, 2026);
      const end = filing.end.toISOString().slice(0, 10);
      const hit = calendar.find((p) => p.periodEnd === end);
      expect(hit?.dueDate).toBe(filing.dueDate.toISOString().slice(0, 10));
    }
  });

  it("leaves monthly and quarterly staggers unchanged", () => {
    expect(vatPeriodsDueInYear("monthly", 1, 2026)).toHaveLength(12);
    expect(vatPeriodsDueInYear("quarterly", 2, 2026).map((p) => p.periodEnd)).toEqual([
      "2026-01-31",
      "2026-04-30",
      "2026-07-31",
      "2026-10-31",
    ]);
  });

  it("leaves corporate tax deadlines unchanged", () => {
    expect(ctPeriodsDueInYear(2026, 1)).toEqual([
      { periodStart: "2025-01-01", periodEnd: "2025-12-31", dueDate: "2026-09-30" },
    ]);
  });
});
