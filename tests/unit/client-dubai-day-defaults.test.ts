import { describe, it, expect, vi } from "vitest";
import { filterBills, billTabCounts } from "../../client/src/lib/bill-filters";
import { overdueDaysFor } from "../../client/src/lib/invoice-overdue";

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
});
