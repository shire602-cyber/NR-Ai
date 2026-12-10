import { describe, expect, it, vi } from "vitest";

// The scheduler module pulls in storage and the executor; only its pure helper is used here.
vi.mock("../../server/storage", () => ({ storage: {} }));
vi.mock("../../server/services/socket.service", () => ({ createAndEmitNotification: vi.fn() }));
vi.mock("../../server/services/report-render/delivery", () => ({
  executeReportDeliveryRun: vi.fn(),
  recoverInterruptedReportDeliveryRuns: vi.fn(),
  setRunNotification: vi.fn(),
}));

import { retryPeriodClock } from "../../server/services/report-delivery-scheduler.service";
import { deliveryPeriod } from "../../server/services/report-render/pack";

type Run = {
  id: string;
  scheduledFor: Date;
  createdAt: Date;
  retriedFromRunId: string | null;
  snapshot: Record<string, unknown>;
};

const run = (
  id: string,
  scheduledFor: string,
  createdAt: string,
  from: string | null = null,
  snapshot: Record<string, unknown> = {}
): Run => ({
  id,
  scheduledFor: new Date(scheduledFor),
  createdAt: new Date(createdAt),
  retriedFromRunId: from,
  snapshot,
});

/** The period the retry's pack covers, through the real deliveryPeriod. */
async function retryPeriod(cadence: string, failed: Run, others: Run[] = []) {
  const byId = new Map([failed, ...others].map((r) => [r.id, r]));
  const clock = await retryPeriodClock(cadence, failed, async (id) => byId.get(id));
  return deliveryPeriod(cadence, clock);
}

describe("T-1057 a retried report pack keeps the original month", () => {
  it("the real clock is the bug: a June monthly pack retried in July covers June", () => {
    expect(deliveryPeriod("Monthly", new Date("2026-07-08T09:00:00.000Z"))).toEqual({
      from: "2026-06-01",
      to: "2026-06-30",
    });
  });

  it("a monthly Jun 1 window retried Jul 8 covers May, as the original did", async () => {
    const failed = run("r1", "2026-06-01T08:00:00.000Z", "2026-06-01T08:05:00.000Z");
    expect(await retryPeriod("Monthly", failed)).toEqual({ from: "2026-05-01", to: "2026-05-31" });
  });

  it("a tax-deadline Jun 15 window covers May however late it is retried", async () => {
    const failed = run("r1", "2026-06-15T08:00:00.000Z", "2026-07-05T09:00:00.000Z");
    expect(await retryPeriod("Tax deadline", failed)).toEqual({
      from: "2026-05-01",
      to: "2026-05-31",
    });
  });

  it("a Jan 31 month-end window covers January even if created after UAE midnight", async () => {
    const failed = run("r1", "2026-01-31T17:00:00.000Z", "2026-01-31T21:00:00.000Z");
    expect(await retryPeriod("Month-end close", failed)).toEqual({
      from: "2026-01-01",
      to: "2026-01-31",
    });
  });

  it("daily, weekdays and weekly keep the original month to date", async () => {
    for (const cadence of ["Daily", "Weekdays", "Weekly on Monday"]) {
      const failed = run("r1", "2026-06-10T08:00:00.000Z", "2026-06-10T08:10:00.000Z");
      expect(await retryPeriod(cadence, failed)).toEqual({ from: "2026-06-01", to: "2026-06-10" });
    }
  });

  it("a retry of a retry follows the chain to the first run", async () => {
    const first = run("a", "2026-06-01T08:00:00.000Z", "2026-06-01T08:05:00.000Z");
    const second = run("b", "2026-07-08T09:00:00.000Z", "2026-07-08T09:00:01.000Z", "a");
    const third = run("c", "2026-08-20T09:00:00.000Z", "2026-08-20T09:00:01.000Z", "b");
    expect(await retryPeriod("Monthly", third, [first, second])).toEqual({
      from: "2026-05-01",
      to: "2026-05-31",
    });
  });

  it("a retry of a manual send covers the month it was sent in", async () => {
    const manual = run("m", "2026-06-12T09:00:00.000Z", "2026-06-12T09:00:00.100Z");
    const retry = run("n", "2026-07-08T09:00:00.000Z", "2026-07-08T09:00:00.100Z", "m");
    expect(await retryPeriod("Monthly", retry, [manual])).toEqual({
      from: "2026-05-01",
      to: "2026-05-31",
    });
  });

  it("keeps the real clock when the chain cannot be followed", async () => {
    const orphan = run("o", "2026-07-08T09:00:00.000Z", "2026-07-08T09:00:00.000Z", "missing");
    expect(await retryPeriodClock("Monthly", orphan, async () => undefined)).toBeUndefined();
    const loop = run("l", "2026-07-08T09:00:00.000Z", "2026-07-08T09:00:00.000Z", "l");
    expect(await retryPeriodClock("Monthly", loop, async () => loop)).toBeUndefined();
  });

  describe("runs that store their period clock", () => {
    it("a stored clock wins over inference and over an edited cadence", async () => {
      // First-ever month-end run scanned after UAE midnight: window 17:00 UTC on Jan 31.
      const failed = run("r", "2026-01-31T21:00:00.000Z", "2026-01-31T21:00:05.000Z", null, {
        periodClock: "2026-01-31T17:00:00.000Z",
      });
      expect(await retryPeriod("Month-end close", failed)).toEqual({
        from: "2026-01-01",
        to: "2026-01-31",
      });
      // Cadence edited to weekly afterwards: still the stored clock, month to date.
      expect(await retryPeriod("Weekly on Monday", failed)).toEqual({
        from: "2026-01-01",
        to: "2026-01-31",
      });
    });

    it("weekly after skipped windows keeps the original date, not today", async () => {
      const failed = run("r", "2026-06-22T08:00:00.000Z", "2026-06-24T09:00:00.000Z", null, {
        periodClock: "2026-06-22T08:00:00.000Z",
      });
      expect(await retryPeriod("Weekly on Monday", failed)).toEqual({
        from: "2026-06-01",
        to: "2026-06-22",
      });
    });

    it("a retry of a retry finds the key on the run it copied it from or on the first run", async () => {
      const first = run("a", "2026-06-01T08:00:00.000Z", "2026-06-01T08:05:00.000Z", null, {
        periodClock: "2026-06-01T08:00:00.000Z",
      });
      const second = run("b", "2026-07-08T09:00:00.000Z", "2026-07-08T09:00:01.000Z", "a");
      const third = run("c", "2026-08-20T09:00:00.000Z", "2026-08-20T09:00:01.000Z", "b");
      expect(await retryPeriod("Monthly", third, [first, second])).toEqual({
        from: "2026-05-01",
        to: "2026-05-31",
      });
    });

    it("a malformed or non-string key is ignored and the old inference applies", async () => {
      for (const bad of ["not-a-date", 12, null, "2026-06-01", "2026-13-40T00:00:00.000Z"]) {
        const failed = run("r", "2026-06-01T08:00:00.000Z", "2026-06-01T08:05:00.000Z", null, {
          periodClock: bad,
        });
        expect(await retryPeriod("Monthly", failed)).toEqual({
          from: "2026-05-01",
          to: "2026-05-31",
        });
      }
    });
  });
});
