/**
 * Firm corporate-tax due date and firm days-until (follow-up to #278, review 6101397174):
 * the firm CT window uses the canonical `ctFilingDeadline` (9 months after the period end, a
 * month-end period end stays a month-end), and `daysUntil` counts Dubai calendar days.
 */
import { describe, expect, it } from "vitest";
import { ctFilingDeadline } from "../../server/services/corporate-tax/deadlines";
import {
  corporateTaxWindow,
  nextCorporateTaxFilingWindow,
} from "../../server/services/firm-clients.service";
import { daysUntil, vatHealthFromReturn } from "../../server/routes/firm/shared";

const day = (d: Date) => d.toISOString().slice(0, 10);

describe("firm CT window due date equals ctFilingDeadline", () => {
  // Fiscal year start month s -> period end is the last day of month s-1 (31 Dec for s = 1).
  const cases: Array<[number, string, string]> = [
    [2, "2026-01-31", "2026-10-31"],
    [3, "2026-02-28", "2026-11-30"],
    [4, "2026-03-31", "2026-12-31"],
    [5, "2026-04-30", "2027-01-31"],
    [6, "2026-05-31", "2027-02-28"],
    [7, "2026-06-30", "2027-03-31"],
    [8, "2026-07-31", "2027-04-30"],
    [9, "2026-08-31", "2027-05-31"],
    [10, "2026-09-30", "2027-06-30"],
    [11, "2026-10-31", "2027-07-31"],
    [12, "2026-11-30", "2027-08-31"],
    [1, "2025-12-31", "2026-09-30"],
  ];

  it.each(cases)("start month %i: period end %s -> due %s", (startMonth, periodEnd, due) => {
    // A "now" inside the period that ends on `periodEnd`, mid-month and mid-day Dubai.
    const [y, m] = periodEnd.split("-").map(Number);
    const now = new Date(Date.UTC(y, m - 1, 15, 6));
    const w = corporateTaxWindow(now, startMonth);
    expect(day(w.periodEnd)).toBe(periodEnd);
    expect(day(w.dueDate)).toBe(ctFilingDeadline(periodEnd));
    expect(day(w.dueDate)).toBe(due);
  });

  it("covers the leap-year February period end and the named examples", () => {
    expect(ctFilingDeadline("2028-02-29")).toBe("2028-11-30");
    const leap = corporateTaxWindow(new Date("2027-12-15T06:00:00Z"), 3);
    expect(day(leap.periodEnd)).toBe("2028-02-29");
    expect(day(leap.dueDate)).toBe("2028-11-30");
    // 28 Feb 2026 -> 30 Nov 2026 (old code: 28 Nov).
    const feb = corporateTaxWindow(new Date("2025-12-15T06:00:00Z"), 3);
    expect(day(feb.periodEnd)).toBe("2026-02-28");
    expect(day(feb.dueDate)).toBe("2026-11-30");
    // 30 Jun -> 31 Mar (old code: 30 Mar).
    expect(day(corporateTaxWindow(new Date("2026-01-15T06:00:00Z"), 7).dueDate)).toBe("2027-03-31");
  });

  it("the previous-period window uses the same rule", () => {
    // Start month 7 at 2026-03-15: previous period ended 30 Jun 2025, due 31 Mar 2026.
    const w = nextCorporateTaxFilingWindow(new Date("2026-03-15T06:00:00Z"), 7);
    expect(day(w.periodEnd)).toBe("2025-06-30");
    expect(day(w.dueDate)).toBe("2026-03-31");
  });

  it("flips to the next period on the Dubai day after the 31 Mar due day, not at UTC midnight", () => {
    // Still the due day at 23:30 Dubai on 31 Mar (19:30Z): previous return is next.
    expect(day(nextCorporateTaxFilingWindow(new Date("2026-03-31T19:30:00Z"), 7).dueDate)).toBe(
      "2026-03-31"
    );
    // 00:30 Dubai on 1 Apr (20:30Z on 31 Mar): flipped to the active period.
    expect(day(nextCorporateTaxFilingWindow(new Date("2026-03-31T20:30:00Z"), 7).periodEnd)).toBe(
      "2026-06-30"
    );
    // On 30 Mar the old clamped date (30 Mar) would already have flipped; it must not.
    expect(day(nextCorporateTaxFilingWindow(new Date("2026-03-30T21:00:00Z"), 7).dueDate)).toBe(
      "2026-03-31"
    );
  });

  it("reads the fiscal period start month from the Dubai day, not the UTC month", () => {
    // 00:30 Dubai on 1 Jul 2026 is still 30 Jun in UTC. The new fiscal year (start month 7)
    // has begun in Dubai.
    const w = corporateTaxWindow(new Date("2026-06-30T20:30:00Z"), 7);
    expect(day(w.periodStart)).toBe("2026-07-01");
    expect(day(w.periodEnd)).toBe("2027-06-30");
  });
});

describe("firm daysUntil counts Dubai calendar days", () => {
  it("01:00 Dubai (21:00Z the day before) for a VAT return due 2026-04-28 is 27", () => {
    const now = new Date("2026-03-31T21:00:00Z"); // 01:00 on 1 Apr in Dubai
    expect(daysUntil(new Date("2026-04-28T00:00:00Z"), now)).toBe(27);
    expect(daysUntil("2026-04-28", now)).toBe(27);
    expect(daysUntil("2026-04-28T00:00:00Z", now)).toBe(27);
  });

  it("due today is 0 (not overdue) and the next day is -1", () => {
    expect(daysUntil("2026-04-28T00:00:00Z", new Date("2026-04-28T19:59:00Z"))).toBe(0);
    expect(daysUntil("2026-04-28T00:00:00Z", new Date("2026-04-28T20:01:00Z"))).toBe(-1);
  });

  it("returns null for no or invalid date", () => {
    expect(daysUntil(null, new Date())).toBeNull();
    expect(daysUntil("nope", new Date())).toBeNull();
  });

  it("vatHealthFromReturn keeps its thresholds on the Dubai day", () => {
    const vat = (due: string) => ({ status: "draft", dueDate: due });
    const due = "2026-04-28T00:00:00Z";
    // 01:00 Dubai on 14 Apr is exactly 14 days out -> due-soon (the old ceil() gave 15).
    expect(vatHealthFromReturn(vat(due), new Date("2026-04-13T21:00:00Z"))).toBe("due-soon");
    expect(vatHealthFromReturn(vat(due), new Date("2026-04-12T21:00:00Z"))).toBe("on-track");
    expect(vatHealthFromReturn(vat(due), new Date("2026-04-28T10:00:00Z"))).toBe("due-soon");
    expect(vatHealthFromReturn(vat(due), new Date("2026-04-28T20:30:00Z"))).toBe("overdue");
  });
});
