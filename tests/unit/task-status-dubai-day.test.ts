import { describe, it, expect, vi } from "vitest";
import { taskDaysLeft, taskDueStatus } from "../../client/src/lib/task-status";
import { overdueDaysFor } from "../../client/src/lib/invoice-overdue";
import { clientNeedsAttention, vatDueSoon } from "../../client/src/pages/firm/portfolio/helpers";

// 20:30Z on 31 March is 00:30 on 1 April in Dubai. Must hold in any process time zone.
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

const open = (dueDate: string) => ({ status: "pending", dueDate });

describe("task status uses the Dubai day", () => {
  it("a task due on the Dubai day is not overdue", () => {
    expect(at(() => taskDueStatus(open("2026-04-01")))).toBe("due_soon");
    expect(at(() => taskDaysLeft("2026-04-01"))).toBe(0);
  });

  it("a task due the day before the Dubai day is overdue", () => {
    expect(at(() => taskDueStatus(open("2026-03-31")))).toBe("overdue");
  });

  it("a day-boundary instant resolves to the same day as the badge rule", () => {
    const stored = "2026-03-31T20:00:00.000Z"; // 2026-04-01 00:00 in Dubai
    expect(at(() => taskDueStatus(open(stored)))).toBe("due_soon");
    expect(at(() => taskDaysLeft(stored))).toBe(0);
    expect(at(() => overdueDaysFor(stored))).toBe(0);
    expect(at(() => overdueDaysFor("2026-04-01"))).toBe(0);
  });

  it("due soon is within 3 days, otherwise pending; completed wins", () => {
    expect(at(() => taskDueStatus(open("2026-04-04")))).toBe("due_soon");
    expect(at(() => taskDueStatus(open("2026-04-05")))).toBe("pending");
    expect(at(() => taskDueStatus({ status: "completed", dueDate: "2026-03-01" }))).toBe(
      "completed"
    );
  });

  it("firm VAT attention and due-soon use the Dubai day", () => {
    const client = (dueDate: string) =>
      ({ outstandingAr: 0, vatStatus: { dueDate, filingRecorded: false } }) as never;
    expect(at(() => clientNeedsAttention(client("2026-04-01")))).toBe(false);
    expect(at(() => clientNeedsAttention(client("2026-03-31")))).toBe(true);
    expect(at(() => vatDueSoon(client("2026-04-01")))).toBe(true);
    expect(at(() => vatDueSoon(client("2026-03-31")))).toBe(false);
  });
});
