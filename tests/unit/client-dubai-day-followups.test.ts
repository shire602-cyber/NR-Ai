import { describe, it, expect, vi } from "vitest";
import { format } from "date-fns";
import { computeInvoiceTiles } from "../../client/src/lib/invoice-tiles";
import { overdueDaysFor } from "../../client/src/lib/invoice-overdue";
import { uaeMonthBounds } from "../../client/src/lib/uae-month";
import {
  daysUntilUae,
  uaeQuarterBounds,
  uaeTodayAsLocalDate,
} from "../../client/src/lib/uae-calendar";
import { uaeToday } from "../../shared/uae-date";

// 20:30Z on 31 March is 00:30 on 1 April in Dubai (UTC+4). The process TZ is whatever the runner
// uses (UTC in CI, the developer's zone locally); every assertion must hold in any zone.
const INSTANT = new Date("2026-03-31T20:30:00Z");
const PROCESS_TZ = process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone;

function at<T>(fn: () => T): T {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(INSTANT);
    return fn();
  } finally {
    vi.useRealTimers();
  }
}

describe(`Dubai-day follow-ups (process TZ: ${PROCESS_TZ})`, () => {
  it("the invoice form default formats to the Dubai date", () => {
    at(() => {
      expect(format(uaeTodayAsLocalDate(), "yyyy-MM-dd")).toBe("2026-04-01");
    });
    // Explicit instants in any zone give the Dubai date, not the browser-local one.
    expect(format(uaeTodayAsLocalDate(new Date("2026-12-31T21:00:00Z")), "yyyy-MM-dd")).toBe(
      "2027-01-01"
    );
    expect(format(uaeTodayAsLocalDate(new Date("2026-06-15T10:00:00Z")), "yyyy-MM-dd")).toBe(
      "2026-06-15"
    );
  });

  it("the overview tiles and the overdue badge agree on the Dubai day", () => {
    const invoices = [
      { status: "sent", dueDate: "2026-03-31", openBalanceBase: 100, total: 100 },
      { status: "sent", dueDate: "2026-04-01", openBalanceBase: 50, total: 50 },
    ] as any[];
    const tiles = at(() => computeInvoiceTiles(invoices, uaeToday()));
    const overdue = tiles.find((t) => t.key === "overdue")!;
    const badge = at(() => invoices.filter((i) => overdueDaysFor(i.dueDate) > 0));
    expect(overdue.count).toBe(1);
    expect(overdue.count).toBe(badge.length);
    expect(overdue.value).toBe(100);
  });

  it("DocumentChasing day counts are calendar-day differences from the Dubai day", () => {
    at(() => {
      expect(daysUntilUae(new Date(2026, 2, 31))).toBe(-1); // overdue by 1
      expect(daysUntilUae(new Date(2026, 3, 1))).toBe(0);
      expect(daysUntilUae(new Date(2026, 3, 15))).toBe(14);
    });
  });

  it("the VAT quarter is Q2 2026 at the Dubai 1 April", () => {
    const q = at(() => uaeQuarterBounds());
    expect(format(q.start, "yyyy-MM-dd")).toBe("2026-04-01");
    expect(format(q.end, "yyyy-MM-dd")).toBe("2026-06-30");
    const q1 = uaeQuarterBounds("2026-03-31");
    expect(format(q1.start, "yyyy-MM-dd")).toBe("2026-01-01");
    expect(format(q1.end, "yyyy-MM-dd")).toBe("2026-03-31");
    expect(format(uaeQuarterBounds("2026-12-31").end, "yyyy-MM-dd")).toBe("2026-12-31");
  });

  it("uaeMonthBounds handles leap-year February and December", () => {
    expect(uaeMonthBounds("2028-02-10")).toEqual({ start: "2028-02-01", end: "2028-02-29" });
    expect(uaeMonthBounds("2027-02-10")).toEqual({ start: "2027-02-01", end: "2027-02-28" });
    expect(uaeMonthBounds("2026-12-15")).toEqual({ start: "2026-12-01", end: "2026-12-31" });
  });
});
