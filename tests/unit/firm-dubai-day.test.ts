/**
 * Firm VAT days-until and the corporate-tax filing window on the Dubai day (follow-up to #277):
 * a due date is a business day; "now" is read as its Dubai calendar day.
 */
import { describe, expect, it } from "vitest";
import { daysUntil } from "../../server/services/firm-value-ops.service";
import { nextCorporateTaxFilingWindow } from "../../server/services/firm-clients.service";
import { calendarDateKey } from "../../shared/uae-date";

// 10:00 in Dubai on 1 April 2026.
const MID_DAY_DUBAI = new Date("2026-04-01T06:00:00.000Z");

describe("firm value-ops daysUntil (VAT due)", () => {
  it("counts Dubai calendar days whichever way the due date is stored", () => {
    for (const due of ["2026-04-15T00:00:00Z", "2026-04-14T20:00:00Z", "2026-04-15"]) {
      expect(daysUntil(due, MID_DAY_DUBAI)).toBe(14);
    }
    expect(daysUntil("2026-04-01T00:00:00Z", MID_DAY_DUBAI)).toBe(0);
    expect(daysUntil("2026-03-31T00:00:00Z", MID_DAY_DUBAI)).toBe(-1);
  });

  it("a due day is overdue (-1) once the Dubai day has rolled over, not before", () => {
    // 01:00 Dubai on 2 April is 21:00Z on 1 April. A UTC-midnight 1 April due date is overdue.
    expect(daysUntil("2026-04-01T00:00:00Z", new Date("2026-04-01T21:00:00Z"))).toBe(-1);
    // 23:00 Dubai on 1 April is 19:00Z: still the due day.
    expect(daysUntil("2026-04-01T00:00:00Z", new Date("2026-04-01T19:00:00Z"))).toBe(0);
  });

  it("returns null with no usable due date", () => {
    expect(daysUntil(null, MID_DAY_DUBAI)).toBeNull();
    expect(daysUntil("not a date", MID_DAY_DUBAI)).toBeNull();
  });
});

describe("nextCorporateTaxFilingWindow on the Dubai day", () => {
  it("keeps the previous period's return as next through its whole Dubai due day", () => {
    const previous = nextCorporateTaxFilingWindow(new Date("2026-06-01T06:00:00Z"), 1);
    const dueDay = calendarDateKey(previous.dueDate);
    const midDay = new Date(`${dueDay}T06:00:00Z`); // 10:00 Dubai on the due day
    expect(nextCorporateTaxFilingWindow(midDay, 1).dueDate).toEqual(previous.dueDate);
    // 00:30 Dubai the next day: the previous return is past due, so the active window is next.
    const nextDay = new Date(`${dueDay}T20:30:00Z`);
    expect(nextCorporateTaxFilingWindow(nextDay, 1).dueDate.getTime()).toBeGreaterThan(
      previous.dueDate.getTime()
    );
  });
});
