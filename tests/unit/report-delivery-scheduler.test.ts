import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReportDeliveryRunSummary } from "../../server/storage/types";

const companyId = "11111111-1111-4111-8111-111111111111";
const userId = "22222222-2222-4222-8222-222222222222";

type MockDeliveryRun = Omit<ReportDeliveryRunSummary, "errorMessage" | "blockedReason"> & {
  companyId?: string;
  errorMessage?: string | null;
  blockedReason?: string | null;
  createdAt: Date;
  [key: string]: unknown;
};

const mockRunStore = vi.hoisted(() => ({
  runs: [] as MockDeliveryRun[],
}));

vi.mock("../../server/storage", () => {
  const storage: any = {
    getAllCompanies: vi.fn(async () => []),
    getReportDeliverySubscriptionSettings: vi.fn(async () => []),
    getReportDeliveryRuns: vi.fn(async () => []),
    getRecentReportDeliveryRunSummaries: vi.fn(
      async (targetCompanyId: string, options?: { limit?: number }) => {
        const limit = options?.limit ?? 200;
        return [...mockRunStore.runs]
          .filter((run) => run.companyId === undefined || run.companyId === targetCompanyId)
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
          .slice(0, limit)
          .map(
            (run): ReportDeliveryRunSummary => ({
              id: run.id,
              subscriptionId: run.subscriptionId,
              scheduledFor: run.scheduledFor,
              status: run.status,
              readinessStatus: run.readinessStatus,
              errorMessage: run.errorMessage ?? null,
              readyReportCount: run.readyReportCount,
              reportCount: run.reportCount,
              blockedReason: run.blockedReason ?? null,
            })
          );
      }
    ),
    resolveCompanyActorUserId: vi.fn(async () => userId),
    createReportDeliveryRun: vi.fn(async (run: any) => ({
      id: "run-1",
      ...run,
      createdAt: new Date("2026-06-22T09:00:00.000Z"),
      updatedAt: new Date("2026-06-22T09:00:00.000Z"),
    })),
    createReportDeliverySchedulerScan: vi.fn(async (scan: any) => ({
      id: "scan-1",
      ...scan,
      createdAt: new Date("2026-06-22T09:00:00.000Z"),
    })),
  };
  // T-1055: the real claim inserts the run under a lock (tests/db/t1055-report-run-claim.test.ts);
  // here it creates the run through the same mock so the existing assertions on the run input hold.
  storage.claimReportDeliveryRun = vi.fn(async (input: any) => ({
    outcome: "claimed",
    run: await storage.createReportDeliveryRun(input.run),
  }));
  return { storage };
});

// WQ7: the scan reads the per-company Automations switches; none is switched off here.
vi.mock("../../server/platform/company-automations", () => ({
  automationWritesAllowed: vi.fn(async () => true),
  companiesWithAutomationOff: vi.fn(async () => new Set<string>()),
  recordAutomationRun: vi.fn(async () => undefined),
}));

vi.mock("../../server/services/socket.service", () => ({
  createAndEmitNotification: vi.fn(async (data: any) => ({
    id: "notification-1",
    ...data,
    createdAt: new Date("2026-06-22T09:00:00.000Z"),
  })),
}));

// W5-A (R12-01): queue/retry now render and email through the executor; its behaviour is
// covered end-to-end in tests/db/report-delivery-outbox.test.ts.
vi.mock("../../server/services/report-render/delivery", () => ({
  executeReportDeliveryRun: vi.fn(async ({ runId }: any) => ({
    id: runId,
    status: "sent",
    recipientAddresses: ["owner@example.com"],
    errorMessage: null,
    blockedReason: null,
  })),
  setRunNotification: vi.fn(async (_companyId: string, runId: string, notificationId: string) => ({
    id: runId,
    status: "sent",
    notificationId,
  })),
  recoverInterruptedReportDeliveryRuns: vi.fn(async () => 0),
  refreshReportDeliveryRuns: vi.fn(async (runs: any[]) => runs),
  cancelPendingRunEmails: vi.fn(async () => undefined),
  parseRecipientEmails: (value: string) =>
    (value.match(/[^\s,;]+@[^\s,;]+\.[^\s,;]+/g) ?? []).map((e) => e.toLowerCase()),
  listRunArtifacts: vi.fn(async () => []),
  getRunArtifact: vi.fn(async () => undefined),
}));

import { storage } from "../../server/storage";
import { automationWritesAllowed } from "../../server/platform/company-automations";
import { executeReportDeliveryRun } from "../../server/services/report-render/delivery";
import { createAndEmitNotification } from "../../server/services/socket.service";
import { getReportDeliveryPlans } from "../../server/services/report-delivery.service";
import { deliveryPeriod } from "../../server/services/report-render/pack";
import {
  getReportDeliveryScheduleDecision,
  scanDueReportDeliveries,
  scheduledRunClaim,
} from "../../server/services/report-delivery-scheduler.service";

describe("report delivery scheduler", () => {
  beforeEach(() => {
    vi.mocked(storage.getAllCompanies).mockResolvedValue([
      {
        id: companyId,
        name: "Demo LLC",
        baseCurrency: "AED",
        country: "AE",
        trn: null,
        address: null,
        companyType: "business",
        createdAt: new Date("2026-06-01T00:00:00.000Z"),
      } as any,
    ]);
    vi.mocked(storage.getReportDeliverySubscriptionSettings).mockResolvedValue([]);
    vi.mocked(storage.getReportDeliveryRuns).mockResolvedValue([]);
    vi.mocked(storage.getReportDeliveryRuns).mockClear();
    mockRunStore.runs = [];
    vi.mocked(storage.getRecentReportDeliveryRunSummaries).mockClear();
    vi.mocked(storage.resolveCompanyActorUserId).mockResolvedValue(userId);
    vi.mocked(storage.createReportDeliveryRun).mockClear();
    vi.mocked(storage.claimReportDeliveryRun).mockClear();
    vi.mocked(storage.createReportDeliverySchedulerScan).mockClear();
    vi.mocked(executeReportDeliveryRun).mockClear();
    vi.mocked(createAndEmitNotification).mockClear();
  });

  it("queues initial subscriptions only when their cadence window is due", () => {
    const [ownerWeekly] = getReportDeliveryPlans({
      persona: "owner",
      now: new Date("2026-06-16T09:00:00.000Z"),
    });

    expect(
      getReportDeliveryScheduleDecision(ownerWeekly, null, new Date("2026-06-16T09:00:00.000Z"))
    ).toMatchObject({
      shouldQueue: false,
      reason: "not_due",
    });

    expect(
      getReportDeliveryScheduleDecision(ownerWeekly, null, new Date("2026-06-22T09:00:00.000Z"))
    ).toMatchObject({
      shouldQueue: true,
      reason: "due",
      scheduledFor: new Date("2026-06-22T09:00:00.000Z"),
    });
  });

  it("uses the latest run schedule to avoid duplicate delivery queues", () => {
    const [ownerWeekly] = getReportDeliveryPlans({
      persona: "owner",
      now: new Date("2026-06-22T09:00:00.000Z"),
    });

    const latestRun = {
      scheduledFor: new Date("2026-06-22T08:00:00.000Z"),
    };

    expect(
      getReportDeliveryScheduleDecision(
        ownerWeekly,
        latestRun,
        new Date("2026-06-22T09:00:00.000Z")
      )
    ).toMatchObject({
      shouldQueue: false,
      reason: "not_due",
      scheduledFor: new Date("2026-06-29T08:00:00.000Z"),
    });

    expect(
      getReportDeliveryScheduleDecision(
        ownerWeekly,
        latestRun,
        new Date("2026-06-29T09:00:00.000Z")
      )
    ).toMatchObject({
      shouldQueue: true,
      reason: "due",
      scheduledFor: new Date("2026-06-29T08:00:00.000Z"),
    });
  });

  describe("T-1053 catch-up after a long pause", () => {
    const [base] = getReportDeliveryPlans({
      persona: "owner",
      now: new Date("2026-06-22T09:00:00.000Z"),
    });
    const decide = (cadence: string, last: string, now: string) =>
      getReportDeliveryScheduleDecision(
        { ...base, cadence },
        { scheduledFor: new Date(last) },
        new Date(now)
      );

    it("schedules only the latest due weekly window after weeks of silence", () => {
      const d = decide("Weekly on Monday", "2026-06-01T08:00:00.000Z", "2026-06-24T09:00:00.000Z");
      expect(d).toMatchObject({
        shouldQueue: true,
        scheduledFor: new Date("2026-06-22T08:00:00.000Z"),
      });
    });

    it("keeps the window right after the last run when only one was missed", () => {
      const d = decide("Weekly on Monday", "2026-06-15T08:00:00.000Z", "2026-06-22T11:30:00.000Z");
      expect(d).toMatchObject({
        shouldQueue: true,
        scheduledFor: new Date("2026-06-22T08:00:00.000Z"),
      });
      expect(d.skippedWindows).toBeFalsy();
    });

    it("never skips the current window and is not due before it opens", () => {
      expect(
        decide("Weekly on Monday", "2026-06-15T08:00:00.000Z", "2026-06-22T07:59:00.000Z")
      ).toMatchObject({ shouldQueue: false, reason: "not_due" });
    });

    it("handles month ends (28-31) after a pause", () => {
      expect(
        decide("Month-end close", "2026-01-31T17:00:00.000Z", "2026-03-02T09:00:00.000Z")
      ).toMatchObject({
        shouldQueue: true,
        scheduledFor: new Date("2026-02-28T17:00:00.000Z"),
      });
      expect(
        decide("Month-end close", "2026-01-31T17:00:00.000Z", "2026-04-05T09:00:00.000Z")
      ).toMatchObject({
        shouldQueue: true,
        scheduledFor: new Date("2026-03-31T17:00:00.000Z"),
      });
    });

    it("handles monthly and tax-deadline cadences", () => {
      expect(
        decide("Monthly", "2026-01-01T08:00:00.000Z", "2026-06-20T09:00:00.000Z")
      ).toMatchObject({ scheduledFor: new Date("2026-06-01T08:00:00.000Z") });
      expect(
        decide("Tax deadline", "2026-01-15T08:00:00.000Z", "2026-06-20T09:00:00.000Z")
      ).toMatchObject({ scheduledFor: new Date("2026-06-15T08:00:00.000Z") });
    });

    it("scan sends one back-dated pack, with the pack period taken from its window", async () => {
      mockRunStore.runs = [
        {
          id: "old-sent-run",
          companyId,
          subscriptionId: base.id,
          status: "sent",
          readinessStatus: "ready",
          notificationId: null,
          retriedFromRunId: null,
          errorMessage: null,
          scheduledFor: new Date("2026-06-01T08:00:00.000Z"),
          queuedBy: userId,
          channel: "Google Sheets plus email summary",
          format: "Management pack workbook",
          recipients: "Owner",
          deliveryGuardrail: "Review guardrail",
          reportCount: 6,
          readyReportCount: 6,
          triggerRuleCount: 2,
          snapshot: {},
          createdAt: new Date("2026-06-01T09:00:00.000Z"),
          updatedAt: new Date("2026-06-01T09:00:00.000Z"),
        } as any,
      ];
      const now = new Date("2026-06-24T09:00:00.000Z");
      await scanDueReportDeliveries(now);
      const weekly = vi
        .mocked(storage.createReportDeliveryRun)
        .mock.calls.map(([r]: any[]) => r)
        .filter((r: any) => r.subscriptionId === base.id);
      expect(weekly).toHaveLength(1);
      expect(weekly[0].scheduledFor).toEqual(new Date("2026-06-22T08:00:00.000Z"));
      const call = vi
        .mocked(executeReportDeliveryRun)
        .mock.calls.map(([a]: any[]) => a)
        .find((a: any) => a.plan.id === base.id);
      expect(call.now).toEqual(new Date("2026-06-22T08:00:00.000Z"));

      // The created run becomes the latest visible run for the next scans.
      mockRunStore.runs = [
        {
          ...(mockRunStore.runs[0] as any),
          id: "caught-up-run",
          scheduledFor: weekly[0].scheduledFor,
          createdAt: now,
          updatedAt: now,
        },
        ...mockRunStore.runs,
      ];
      const created = () =>
        vi
          .mocked(storage.createReportDeliveryRun)
          .mock.calls.map(([r]: any[]) => r)
          .filter((r: any) => r.subscriptionId === base.id).length;

      await scanDueReportDeliveries(new Date("2026-06-24T10:00:00.000Z"));
      expect(created()).toBe(1);

      await scanDueReportDeliveries(new Date("2026-06-29T09:00:00.000Z"));
      expect(created()).toBe(2);
    });

    it("catches up daily and weekday cadences to the latest window", () => {
      expect(decide("Daily", "2026-06-01T08:00:00.000Z", "2026-06-24T09:00:00.000Z")).toMatchObject(
        {
          shouldQueue: true,
          scheduledFor: new Date("2026-06-24T08:00:00.000Z"),
        }
      );
      // Sunday 21 June: the latest weekday window was Friday 19 June.
      expect(
        decide("Weekdays", "2026-06-12T08:00:00.000Z", "2026-06-21T12:00:00.000Z")
      ).toMatchObject({
        shouldQueue: true,
        scheduledFor: new Date("2026-06-19T08:00:00.000Z"),
      });
    });
  });

  describe("T-1054 the pack period follows the window it is queued for", () => {
    const [base] = getReportDeliveryPlans({
      persona: "owner",
      now: new Date("2026-06-22T09:00:00.000Z"),
    });
    const seedRun = (scheduledFor: string) => {
      mockRunStore.runs = [
        {
          id: "prev-run",
          companyId,
          subscriptionId: base.id,
          status: "sent",
          readinessStatus: "ready",
          notificationId: null,
          retriedFromRunId: null,
          errorMessage: null,
          scheduledFor: new Date(scheduledFor),
          queuedBy: userId,
          channel: "Google Sheets plus email summary",
          format: "Management pack workbook",
          recipients: "Owner",
          deliveryGuardrail: "Review guardrail",
          reportCount: 6,
          readyReportCount: 6,
          triggerRuleCount: 2,
          snapshot: {},
          createdAt: new Date(scheduledFor),
          updatedAt: new Date(scheduledFor),
        } as any,
      ];
    };
    /** Scans once with the cadence forced on the plan; returns the real pack period. */
    const scanPeriod = async (cadence: string, last: string | null, now: string) => {
      vi.mocked(storage.getReportDeliverySubscriptionSettings).mockResolvedValueOnce([
        {
          subscriptionId: base.id,
          enabled: true,
          cadenceOverride: cadence,
          channelOverride: null,
          formatOverride: null,
          recipientsOverride: null,
          deliveryGuardrailOverride: null,
          updatedAt: new Date("2026-01-01T00:00:00.000Z"),
        } as any,
      ]);
      if (last) seedRun(last);
      await scanDueReportDeliveries(new Date(now));
      const call = vi
        .mocked(executeReportDeliveryRun)
        .mock.calls.map(([a]: any[]) => a)
        .find((a: any) => a.plan.id === base.id);
      expect(call, "the subscription was queued").toBeTruthy();
      return deliveryPeriod(call.plan.cadence, call.now);
    };

    it("tax-deadline window due Jun 15 first scanned Jul 5 covers May", async () => {
      expect(
        await scanPeriod("Tax deadline", "2026-05-15T08:00:00.000Z", "2026-07-05T09:00:00.000Z")
      ).toEqual({ from: "2026-05-01", to: "2026-05-31" });
    });

    it("month-end window scanned after UAE midnight still covers the month ending", async () => {
      // Window 17:00 UTC on Jan 31; scan 21:00 UTC is already Feb 1 in the UAE.
      expect(
        await scanPeriod("Month-end close", "2025-12-31T17:00:00.000Z", "2026-01-31T21:00:00.000Z")
      ).toEqual({ from: "2026-01-01", to: "2026-01-31" });
    });

    it("first-ever month-end run scanned after UAE midnight covers the month ending", async () => {
      expect(await scanPeriod("Month-end close", null, "2026-01-31T21:00:00.000Z")).toEqual({
        from: "2026-01-01",
        to: "2026-01-31",
      });
    });

    it("on-time packs cover what they always did", async () => {
      expect(
        await scanPeriod("Tax deadline", "2026-05-15T08:00:00.000Z", "2026-06-15T09:00:00.000Z")
      ).toEqual({ from: "2026-05-01", to: "2026-05-31" });
    });

    it("monthly window due Jun 1 first scanned Jun 30 covers May, not June", async () => {
      expect(
        await scanPeriod("Monthly", "2026-05-01T08:00:00.000Z", "2026-06-30T09:00:00.000Z")
      ).toEqual({
        from: "2026-05-01",
        to: "2026-05-31",
      });
    });

    it("year end: a Dec 31 month-end window scanned after UAE midnight covers December", async () => {
      expect(
        await scanPeriod("Month-end close", "2026-11-30T17:00:00.000Z", "2026-12-31T21:00:00.000Z")
      ).toEqual({ from: "2026-12-01", to: "2026-12-31" });
    });

    it("year end: the Jan 1 monthly window covers December", async () => {
      expect(
        await scanPeriod("Monthly", "2026-12-01T08:00:00.000Z", "2027-01-01T09:00:00.000Z")
      ).toEqual({
        from: "2026-12-01",
        to: "2026-12-31",
      });
    });

    it("stores the exact clock on the run and hands the same value to the executor", async () => {
      // First-ever month-end run scanned at 21:00 UTC: already Feb 1 in the UAE.
      await scanPeriod("Month-end close", null, "2026-01-31T21:00:00.000Z");
      const created = vi
        .mocked(storage.createReportDeliveryRun)
        .mock.calls.map(([r]: any[]) => r)
        .find((r: any) => r.subscriptionId === base.id);
      const call = vi
        .mocked(executeReportDeliveryRun)
        .mock.calls.map(([a]: any[]) => a)
        .find((a: any) => a.plan.id === base.id);
      expect(created.snapshot.periodClock).toBe("2026-01-31T17:00:00.000Z");
      expect(call.now.toISOString()).toBe(created.snapshot.periodClock);
      // A retry weeks later, with the cadence since edited, still covers January.
      expect(deliveryPeriod("Weekly on Monday", new Date(created.snapshot.periodClock))).toEqual({
        from: "2026-01-01",
        to: "2026-01-31",
      });
    });

    it("weekly after skipped windows stores the window date", async () => {
      await scanPeriod("Weekly on Monday", "2026-06-01T08:00:00.000Z", "2026-06-24T09:00:00.000Z");
      const created = vi
        .mocked(storage.createReportDeliveryRun)
        .mock.calls.map(([r]: any[]) => r)
        .find((r: any) => r.subscriptionId === base.id);
      expect(created.snapshot.periodClock).toBe("2026-06-22T08:00:00.000Z");
    });

    it("weekly keeps the scan-time period when the window is only late", async () => {
      expect(
        await scanPeriod("Weekly on Monday", "2026-06-15T08:00:00.000Z", "2026-06-22T11:00:00.000Z")
      ).toEqual({ from: "2026-06-01", to: "2026-06-22" });
    });
  });

  it("skips paused subscriptions before notification delivery", () => {
    const [pausedPlan] = getReportDeliveryPlans({
      persona: "owner",
      now: new Date("2026-06-22T09:00:00.000Z"),
      settings: [
        {
          subscriptionId: "owner-weekly-executive-delivery",
          enabled: false,
          cadenceOverride: null,
          channelOverride: null,
          formatOverride: null,
          recipientsOverride: null,
          deliveryGuardrailOverride: null,
          updatedAt: new Date("2026-06-21T09:00:00.000Z"),
        },
      ],
    });

    expect(
      getReportDeliveryScheduleDecision(pausedPlan, null, new Date("2026-06-22T09:00:00.000Z"))
    ).toMatchObject({
      shouldQueue: false,
      reason: "paused",
    });
  });

  it("scans companies and queues due ready report delivery runs", async () => {
    const result = await scanDueReportDeliveries(new Date("2026-06-22T09:00:00.000Z"));

    expect(result).toMatchObject({
      scannedCompanies: 1,
      scannedSubscriptions: 6,
      queuedRuns: 3,
      errors: 0,
    });
    expect(createAndEmitNotification).toHaveBeenCalledTimes(3);
    expect(storage.createReportDeliveryRun).toHaveBeenCalledTimes(3);
    expect(storage.createReportDeliveryRun).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId,
        subscriptionId: "owner-weekly-executive-delivery",
        queuedBy: userId,
        scheduledFor: new Date("2026-06-22T09:00:00.000Z"),
      })
    );
    expect(storage.createReportDeliverySchedulerScan).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId,
        status: "success",
        scannedSubscriptions: 6,
        queuedRuns: 3,
        skippedPaused: 0,
        skippedSetup: 0,
        skippedNoActor: 0,
        errors: 0,
        snapshot: expect.objectContaining({
          queuedSubscriptionIds: expect.arrayContaining(["owner-weekly-executive-delivery"]),
        }),
      })
    );
  });

  it("skips expired companies before recording any scheduled delivery activity", async () => {
    vi.mocked(automationWritesAllowed).mockResolvedValueOnce(false);

    expect(await scanDueReportDeliveries(new Date("2026-06-22T09:00:00.000Z"))).toMatchObject({
      scannedCompanies: 1,
      scannedSubscriptions: 0,
      queuedRuns: 0,
    });
    expect(storage.createReportDeliveryRun).not.toHaveBeenCalled();
    expect(storage.createReportDeliverySchedulerScan).not.toHaveBeenCalled();
    expect(executeReportDeliveryRun).not.toHaveBeenCalled();
  });

  it("does not create scheduled notifications without a company actor", async () => {
    vi.mocked(storage.resolveCompanyActorUserId).mockResolvedValue(null);

    const result = await scanDueReportDeliveries(new Date("2026-06-22T09:00:00.000Z"));

    expect(result.queuedRuns).toBe(0);
    expect(result.skippedNoActor).toBe(3);
    expect(createAndEmitNotification).not.toHaveBeenCalled();
    expect(storage.createReportDeliveryRun).not.toHaveBeenCalled();
    expect(storage.createReportDeliverySchedulerScan).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId,
        status: "success",
        queuedRuns: 0,
        skippedNoActor: 3,
      })
    );
  });

  it("resumes a subscription whose last run was blocked only by unverified email (T-361)", async () => {
    mockRunStore.runs = [
      {
        id: "blocked-run-1",
        companyId,
        subscriptionId: "owner-weekly-executive-delivery",
        status: "blocked",
        blockedReason: "email_unverified",
        readinessStatus: "ready",
        notificationId: null,
        retriedFromRunId: null,
        errorMessage:
          "Report email was not sent: verify the account email address, then run it again.",
        scheduledFor: new Date("2026-06-15T08:00:00.000Z"),
        queuedBy: userId,
        channel: "Google Sheets plus email summary",
        format: "Management pack workbook",
        recipients: "Owner",
        deliveryGuardrail: "Review guardrail",
        reportCount: 6,
        readyReportCount: 6,
        triggerRuleCount: 2,
        snapshot: {},
        createdAt: new Date("2026-06-15T09:00:00.000Z"),
        updatedAt: new Date("2026-06-15T09:00:00.000Z"),
      },
    ];

    const result = await scanDueReportDeliveries(new Date("2026-06-22T09:00:00.000Z"));

    expect(result).toMatchObject({ queuedRuns: 3, skippedHandoff: 0, errors: 0 });
    expect(storage.createReportDeliveryRun).toHaveBeenCalledWith(
      expect.objectContaining({ subscriptionId: "owner-weekly-executive-delivery" })
    );
  });

  it("skips due scheduled sends that need handoff acknowledgement", async () => {
    mockRunStore.runs = [
      {
        id: "failed-run-1",
        companyId,
        subscriptionId: "owner-weekly-executive-delivery",
        status: "failed",
        readinessStatus: "ready",
        notificationId: null,
        retriedFromRunId: null,
        errorMessage: "Email provider down",
        scheduledFor: new Date("2026-06-15T08:00:00.000Z"),
        queuedBy: userId,
        channel: "Google Sheets plus email summary",
        format: "Management pack workbook",
        recipients: "Owner",
        deliveryGuardrail: "Review guardrail",
        reportCount: 6,
        readyReportCount: 6,
        triggerRuleCount: 2,
        snapshot: {},
        createdAt: new Date("2026-06-15T09:00:00.000Z"),
        updatedAt: new Date("2026-06-15T09:00:00.000Z"),
      },
    ];

    const result = await scanDueReportDeliveries(new Date("2026-06-22T09:00:00.000Z"));

    expect(result).toMatchObject({
      scannedCompanies: 1,
      queuedRuns: 2,
      skippedHandoff: 1,
      skippedNoActor: 0,
      errors: 0,
    });
    expect(createAndEmitNotification).toHaveBeenCalledTimes(2);
    expect(storage.createReportDeliveryRun).toHaveBeenCalledTimes(2);
    expect(storage.createReportDeliveryRun).not.toHaveBeenCalledWith(
      expect.objectContaining({
        subscriptionId: "owner-weekly-executive-delivery",
      })
    );
    expect(storage.createReportDeliverySchedulerScan).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId,
        status: "success",
        queuedRuns: 2,
        snapshot: expect.objectContaining({
          skippedHandoff: 1,
          skippedSubscriptionIds: expect.objectContaining({
            handoff: ["owner-weekly-executive-delivery"],
          }),
          handoffReviews: [
            expect.objectContaining({
              subscriptionId: "owner-weekly-executive-delivery",
              gap: "delivery-gaps",
              latestRunId: "failed-run-1",
              detail: "Email provider down",
            }),
          ],
        }),
      })
    );
  });

  it("records failed scheduled runs and continues scanning remaining subscriptions", async () => {
    // R12-01: the run row is created first; a failure before it exists is recorded as failed.
    vi.mocked(storage.createReportDeliveryRun).mockRejectedValueOnce(
      new Error("Email provider down")
    );

    const result = await scanDueReportDeliveries(new Date("2026-06-22T09:00:00.000Z"));

    expect(result).toMatchObject({
      scannedCompanies: 1,
      scannedSubscriptions: 6,
      queuedRuns: 2,
      errors: 1,
    });
    expect(createAndEmitNotification).toHaveBeenCalledTimes(2);
    expect(executeReportDeliveryRun).toHaveBeenCalledTimes(2);
    expect(storage.createReportDeliveryRun).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId,
        subscriptionId: "owner-weekly-executive-delivery",
        queuedBy: userId,
        status: "failed",
        errorMessage: "Email provider down",
        scheduledFor: new Date("2026-06-22T09:00:00.000Z"),
      })
    );
    expect(storage.createReportDeliverySchedulerScan).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId,
        status: "error",
        queuedRuns: 2,
        errors: 1,
        message: "Email provider down",
      })
    );
  });

  it("queues nothing when the latest run is not due and never calls getReportDeliveryRuns", async () => {
    // Sunday: only the daily accountant close subscription would be due without a recent run.
    const sunday = new Date("2026-06-21T09:00:00.000Z");
    mockRunStore.runs = [
      {
        id: "daily-run-today",
        companyId,
        subscriptionId: "accountant-close-workpaper-delivery",
        scheduledFor: new Date("2026-06-21T08:00:00.000Z"),
        status: "sent",
        readinessStatus: "ready",
        errorMessage: null,
        readyReportCount: 21,
        reportCount: 21,
        blockedReason: null,
        createdAt: new Date("2026-06-21T08:00:00.000Z"),
      },
    ];

    const result = await scanDueReportDeliveries(sunday);

    expect(result).toMatchObject({
      scannedCompanies: 1,
      scannedSubscriptions: 6,
      queuedRuns: 0,
      skippedNotDue: 6,
      errors: 0,
    });
    expect(storage.createReportDeliveryRun).not.toHaveBeenCalled();
    expect(storage.getRecentReportDeliveryRunSummaries).toHaveBeenCalledWith(companyId, {
      limit: 200,
    });
    expect(storage.getReportDeliveryRuns).not.toHaveBeenCalled();
  });

  it("treats a run older than the 200-run window as never run and queues when due", async () => {
    const monday = new Date("2026-06-22T09:00:00.000Z");
    const newestOtherAt = new Date("2026-06-22T08:00:00.000Z");
    // 205 company runs: owner-weekly-executive-delivery's only run is the oldest, created before
    // 204 newer runs of accountant-close-workpaper-delivery, so the 200-run window omits it.
    mockRunStore.runs = [
      {
        id: "owner-old-run",
        companyId,
        subscriptionId: "owner-weekly-executive-delivery",
        scheduledFor: new Date("2026-01-05T08:00:00.000Z"),
        status: "sent",
        readinessStatus: "ready",
        errorMessage: null,
        readyReportCount: 14,
        reportCount: 14,
        blockedReason: null,
        snapshot: { heavy: true },
        createdAt: new Date("2026-01-05T08:00:00.000Z"),
      },
      ...Array.from({ length: 204 }, (_, i) => {
        const at = new Date(newestOtherAt.getTime() - (203 - i) * 60_000);
        return {
          id: `other-run-${i}`,
          companyId,
          subscriptionId: "accountant-close-workpaper-delivery",
          scheduledFor: at,
          status: "sent",
          readinessStatus: "ready",
          errorMessage: null,
          readyReportCount: 21,
          reportCount: 21,
          blockedReason: null,
          snapshot: { seq: i },
          createdAt: at,
        };
      }),
    ];

    const result = await scanDueReportDeliveries(monday);

    expect(result).toMatchObject({
      scannedCompanies: 1,
      scannedSubscriptions: 6,
      queuedRuns: 2,
      skippedNotDue: 4,
      errors: 0,
    });
    expect(storage.createReportDeliveryRun).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId,
        subscriptionId: "owner-weekly-executive-delivery",
        queuedBy: userId,
        scheduledFor: monday,
      })
    );
    expect(storage.createReportDeliveryRun).not.toHaveBeenCalledWith(
      expect.objectContaining({
        subscriptionId: "accountant-close-workpaper-delivery",
      })
    );
    expect(storage.getRecentReportDeliveryRunSummaries).toHaveBeenCalledWith(companyId, {
      limit: 200,
    });
    expect(storage.getReportDeliveryRuns).not.toHaveBeenCalled();
  });

  it("produces a handoff skip and queues nothing for a narrow failed latest run", async () => {
    const sunday = new Date("2026-06-21T09:00:00.000Z");
    mockRunStore.runs = [
      {
        id: "failed-narrow-run",
        companyId,
        subscriptionId: "accountant-close-workpaper-delivery",
        scheduledFor: new Date("2026-06-20T08:00:00.000Z"),
        status: "failed",
        readinessStatus: "ready",
        errorMessage: "SMTP timeout",
        readyReportCount: 21,
        reportCount: 21,
        blockedReason: null,
        createdAt: new Date("2026-06-20T08:00:00.000Z"),
      },
    ];

    const result = await scanDueReportDeliveries(sunday);

    expect(result).toMatchObject({
      scannedCompanies: 1,
      scannedSubscriptions: 6,
      queuedRuns: 0,
      skippedHandoff: 1,
      errors: 0,
    });
    expect(storage.createReportDeliveryRun).not.toHaveBeenCalled();
    expect(storage.getReportDeliveryRuns).not.toHaveBeenCalled();
  });
  // T-1055: the claim key names the window, so two scans of one window name the same key.
  it("names a scheduled run's claim by subscription and window start, not by scan time", () => {
    const sub = "owner-weekly-executive-delivery";
    const cadence = "Every Monday at 8:00 AM";
    const a = scheduledRunClaim(sub, cadence, new Date("2026-06-22T09:00:00.000Z"));
    const b = scheduledRunClaim(sub, cadence, new Date("2026-06-22T17:45:10.000Z"));
    expect(a.claimKey).toBe(`scheduled:${sub}:2026-06-22T08:00:00.000Z`);
    expect(b.claimKey).toBe(a.claimKey);
    expect(a.windowStart).toEqual(new Date("2026-06-22T08:00:00.000Z"));
    expect(scheduledRunClaim(sub, cadence, new Date("2026-06-29T08:00:00.000Z")).claimKey).not.toBe(
      a.claimKey
    );
  });

  it("claims before executing, and a lost claim sends nothing", async () => {
    const monday = new Date("2026-06-22T09:00:00.000Z");
    await scanDueReportDeliveries(monday);
    const claims = vi.mocked(storage.claimReportDeliveryRun).mock.calls.map(([c]: any[]) => c);
    expect(claims.length).toBeGreaterThan(0);
    for (const c of claims) {
      expect(c.kind).toBe("scheduled");
      expect(c.run.claimKey).toMatch(/^scheduled:/);
      expect(c.windowStart).toBeInstanceOf(Date);
    }
    expect(executeReportDeliveryRun).toHaveBeenCalledTimes(claims.length);

    vi.mocked(executeReportDeliveryRun).mockClear();
    vi.mocked(createAndEmitNotification).mockClear();
    for (let i = 0; i < claims.length; i += 1) {
      vi.mocked(storage.claimReportDeliveryRun).mockResolvedValueOnce({ outcome: "duplicate" });
    }
    const result = await scanDueReportDeliveries(monday);
    expect(executeReportDeliveryRun).not.toHaveBeenCalled();
    expect(createAndEmitNotification).not.toHaveBeenCalled();
    expect(result.queuedRuns).toBe(0);
    expect(result.errors).toBe(0);
  });
});
