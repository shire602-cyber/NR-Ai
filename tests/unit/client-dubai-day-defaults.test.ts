import { describe, it, expect, vi } from "vitest";
import { filterBills, billTabCounts } from "../../client/src/lib/bill-filters";
import { overdueDaysFor, defaultPaymentDate } from "../../client/src/lib/invoice-overdue";
import { uaeMonthBounds } from "../../client/src/lib/uae-month";
import { receivableCounts } from "../../client/src/pages/dashboard/receivableCounts";

// 20:30Z on 10 March is 00:30 on 11 March in Dubai (UTC+4).
const LATE_UTC_EVENING = new Date("2026-03-10T20:30:00Z");

function atLateUtcEvening<T>(fn: () => T): T {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(LATE_UTC_EVENING);
    return fn();
  } finally {
    vi.useRealTimers();
  }
}

const bills = [
  { id: "b1", status: "approved", due_date: "2026-03-10", vendor_name: "A", bill_number: "1" },
  { id: "b2", status: "approved", due_date: "2026-03-11", vendor_name: "B", bill_number: "2" },
] as any[];

describe("client business-date defaults use the Dubai day", () => {
  it("bill filters treat a bill due on the Dubai yesterday as overdue", () => {
    const rows = atLateUtcEvening(() => filterBills(bills, "overdue", ""));
    expect(rows.map((b) => b.id)).toEqual(["b1"]);
    const counts = atLateUtcEvening(() => billTabCounts(bills));
    expect(counts.overdue).toBe(1);
  });

  it("invoice overdue days count from the Dubai day", () => {
    atLateUtcEvening(() => {
      expect(overdueDaysFor("2026-03-10")).toBe(1);
      expect(overdueDaysFor("2026-03-11")).toBe(0);
      expect(overdueDaysFor(new Date("2026-03-10T00:00:00Z"))).toBe(1);
    });
    expect(overdueDaysFor("2026-03-10", "2026-03-11")).toBe(1);
    expect(overdueDaysFor("", "2026-03-11")).toBe(0);
  });

  it("overdueDaysFor reads ISO instants as the calendar day they encode", () => {
    expect(overdueDaysFor("2026-03-10T00:00:00.000Z", "2026-03-11")).toBe(1);
    expect(overdueDaysFor("2026-03-10T20:00:00.000Z", "2026-03-11")).toBe(0);
  });

  it("the dashboard overdue count agrees with the Invoices badge", () => {
    const invoices = [
      { status: "sent", dueDate: "2026-03-10T00:00:00.000Z" },
      { status: "sent", dueDate: "2026-03-10T20:00:00.000Z" },
      { status: "sent", dueDate: "2026-03-10" },
      { status: "partial", dueDate: "2026-03-11" },
    ];
    const badge = invoices.filter((i) => overdueDaysFor(i.dueDate, "2026-03-11") > 0).length;
    expect(receivableCounts(invoices, "2026-03-11")).toEqual({ open: 4, overdue: 2 });
    expect(receivableCounts(invoices, "2026-03-11").overdue).toBe(badge);
  });

  it("at 2026-03-31T20:30Z the payment date and VAT month are Dubai 1 April", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-03-31T20:30:00Z"));
      expect(defaultPaymentDate()).toBe("2026-04-01");
      expect(uaeMonthBounds()).toEqual({ start: "2026-04-01", end: "2026-04-30" });
    } finally {
      vi.useRealTimers();
    }
    expect(uaeMonthBounds("2026-02-10")).toEqual({ start: "2026-02-01", end: "2026-02-28" });
  });
});
