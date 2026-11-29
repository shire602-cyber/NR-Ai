import { afterAll, describe, it, expect, vi } from "vitest";
import { taskDaysLeft, taskDueStatus } from "../../client/src/lib/task-status";
import { overdueDaysFor } from "../../client/src/lib/invoice-overdue";
import { isDueDayPast } from "../../shared/uae-date";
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

// 06:00Z on 1 April is 10:00 in Dubai: the due-day instant (20:00Z the day before) has already
// passed, so an instant comparison wrongly calls a task due today overdue. Checked in UTC and
// Los Angeles as well, where the browser's own day differs from the Dubai day.
const MID_DAY = new Date("2026-04-01T06:00:00Z");
const ORIGINAL_TZ = process.env.TZ;
afterAll(() => {
  if (ORIGINAL_TZ === undefined) delete process.env.TZ;
  else process.env.TZ = ORIGINAL_TZ;
});

for (const zone of ["Asia/Dubai", "UTC", "America/Los_Angeles"]) {
  describe(`mid-day Dubai (10:00), process TZ=${zone}`, () => {
    const atMidDay = <T>(fn: () => T): T => {
      process.env.TZ = zone;
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(MID_DAY);
        return fn();
      } finally {
        vi.useRealTimers();
      }
    };

    it("a task due today (stored 20:00Z the day before) is not overdue", () => {
      const stored = "2026-03-31T20:00:00.000Z";
      expect(atMidDay(() => taskDueStatus(open(stored)))).toBe("due_soon");
      expect(atMidDay(() => taskDaysLeft(stored))).toBe(0);
      expect(atMidDay(() => taskDueStatus(open("2026-04-01")))).toBe("due_soon");
      expect(atMidDay(() => isDueDayPast(stored))).toBe(false);
    });

    it("a task due the day before is overdue", () => {
      const stored = "2026-03-30T20:00:00.000Z"; // 31 March in Dubai
      expect(atMidDay(() => taskDueStatus(open(stored)))).toBe("overdue");
      expect(atMidDay(() => taskDueStatus(open("2026-03-31")))).toBe("overdue");
      expect(atMidDay(() => isDueDayPast(stored))).toBe(true);
    });
  });
}

describe("isDueDayPast", () => {
  it("is false for an empty or invalid due date", () => {
    expect(isDueDayPast(null, MID_DAY)).toBe(false);
    expect(isDueDayPast("not a date", MID_DAY)).toBe(false);
  });
});
