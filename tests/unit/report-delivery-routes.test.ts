import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";

const companyId = "11111111-1111-4111-8111-111111111111";
const userId = "22222222-2222-4222-8222-222222222222";

vi.mock("../../server/middleware/auth", () => ({
  authMiddleware: (req: any, _res: any, next: any) => {
    req.user = {
      id: "22222222-2222-4222-8222-222222222222",
      email: "owner@example.com",
      isAdmin: false,
      userType: "customer",
    };
    next();
  },
}));

vi.mock("../../server/storage", () => {
  const storage: any = {
    hasCompanyAccess: vi.fn(async () => true),
    getReportAutomationPreferences: vi.fn(async () => []),
    getReportAutomationPreference: vi.fn(async () => undefined),
    upsertReportAutomationPreference: vi.fn(),
    getReportDeliverySubscriptionSettings: vi.fn(async () => []),
    upsertReportDeliverySubscriptionSetting: vi.fn(),
    getReportDeliveryRuns: vi.fn(async () => []),
    getReportDeliveryRun: vi.fn(async () => undefined),
    getLatestReportDeliveryRunScheduledFor: vi.fn(async () => null),
    getLatestReportDeliverySchedulerScan: vi.fn(async () => null),
    getReportDeliverySchedulerScans: vi.fn(async () => []),
    createReportDeliveryRun: vi.fn(async (run: any) => ({
      id: "run-1",
      ...run,
      createdAt: new Date("2026-06-16T10:00:00.000Z"),
      updatedAt: new Date("2026-06-16T10:00:00.000Z"),
    })),
  };
  // T-1055: the real claim inserts the run under a lock; here it creates it through the same
  // mock, giving a retry the newest run's scheduledFor as the real claim does.
  storage.claimReportDeliveryRun = vi.fn(async (input: any) => {
    const run =
      input.kind === "retry"
        ? {
            ...input.run,
            claimKey: `retry:${input.run.retriedFromRunId}:1`,
            scheduledFor:
              (await storage.getLatestReportDeliveryRunScheduledFor(
                input.run.companyId,
                input.run.subscriptionId
              )) ?? input.run.scheduledFor,
          }
        : input.run;
    return { outcome: "claimed", run: await storage.createReportDeliveryRun(run) };
  });
  return { storage };
});

vi.mock("../../server/services/socket.service", () => ({
  createAndEmitNotification: vi.fn(async (data: any) => ({
    id: "notification-1",
    ...data,
    createdAt: new Date("2026-06-16T10:00:00.000Z"),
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
  refreshReportDeliveryRuns: vi.fn(async (runs: any[]) => runs),
  recoverInterruptedReportDeliveryRuns: vi.fn(async () => 0),
  cancelPendingRunEmails: vi.fn(async () => undefined),
  parseRecipientEmails: (value: string) =>
    (value.match(/[^\s,;]+@[^\s,;]+\.[^\s,;]+/g) ?? []).map((e) => e.toLowerCase()),
  listRunArtifacts: vi.fn(async () => []),
  getRunArtifact: vi.fn(async () => undefined),
}));

import { registerReportDeliveryRoutes } from "../../server/routes/report-delivery.routes";
import {
  executeReportDeliveryRun,
  setRunNotification,
} from "../../server/services/report-render/delivery";
import { createAndEmitNotification } from "../../server/services/socket.service";
import { storage } from "../../server/storage";
import {
  deliveryPeriodClock,
  getReportDeliveryScheduleDecision,
} from "../../server/services/report-delivery-scheduler.service";
import { deliveryPeriod } from "../../server/services/report-render/pack";
import {
  buildReportDeliveryHandoffReview,
  buildReportDeliveryNotificationInput,
  buildReportDeliveryRunInput,
  getReportDeliveryPlans,
} from "../../server/services/report-delivery.service";

function appWithRoutes() {
  const app = express();
  app.use(express.json());
  registerReportDeliveryRoutes(app);
  return app;
}

async function request(
  app: express.Express,
  method: string,
  path: string,
  body?: unknown
): Promise<{ status: number; body: any }> {
  const server = app.listen(0);
  try {
    const addr = server.address();
    if (typeof addr === "string" || !addr) throw new Error("no address");
    const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    try {
      return { status: res.status, body: text ? JSON.parse(text) : null };
    } catch {
      return { status: res.status, body: { raw: text } };
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function missingOptionalReportDeliveryStorage(tableName: string): Error & { code: string } {
  const error = new Error(`relation "${tableName}" does not exist`) as Error & { code: string };
  error.code = "42P01";
  return error;
}

describe("report delivery subscriptions", () => {
  beforeEach(() => {
    vi.mocked(storage.hasCompanyAccess).mockResolvedValue(true);
    vi.mocked(storage.getReportAutomationPreferences).mockResolvedValue([]);
    vi.mocked(storage.getReportAutomationPreference).mockResolvedValue(undefined);
    vi.mocked(storage.upsertReportAutomationPreference).mockReset();
    vi.mocked(storage.getReportDeliverySubscriptionSettings).mockResolvedValue([]);
    vi.mocked(storage.upsertReportDeliverySubscriptionSetting).mockReset();
    vi.mocked(storage.getReportDeliveryRuns).mockResolvedValue([]);
    vi.mocked(storage.getReportDeliveryRun).mockResolvedValue(undefined);
    vi.mocked(storage.getLatestReportDeliverySchedulerScan).mockResolvedValue(null);
    vi.mocked(storage.getReportDeliverySchedulerScans).mockResolvedValue([]);
    vi.mocked(storage.getLatestReportDeliveryRunScheduledFor).mockReset();
    vi.mocked(storage.getLatestReportDeliveryRunScheduledFor).mockResolvedValue(null);
    vi.mocked(storage.createReportDeliveryRun).mockClear();
    vi.mocked(createAndEmitNotification).mockClear();
    vi.mocked(executeReportDeliveryRun).mockClear();
  });

  it("builds persona delivery plans with schedules and deep links", () => {
    const plans = getReportDeliveryPlans({
      persona: "owner",
      now: new Date("2026-06-16T10:00:00.000Z"),
    });

    expect(plans).toHaveLength(2);
    expect(plans[0]).toMatchObject({
      id: "owner-weekly-executive-delivery",
      persona: "owner",
      status: "ready",
      triggerRuleCount: 2,
      suiteCount: 1,
      href: "/reports?tab=balances&persona=owner#report-delivery-subscription-owner-weekly-executive-delivery",
    });
    expect(plans[0].readyReportCount).toBe(plans[0].reportCount);
    expect(plans[0].nextRunAt).toBe("2026-06-22T08:00:00.000Z");
    expect(plans[0].packTemplate?.title).toBe("Owner weekly command pack");
    expect(plans[0].reportSuites[0]).toMatchObject({
      id: "owner-cash-control-suite",
      title: "Owner cash control suite",
      workflow: "Cash control and collections",
      href: "/reports?tab=balances&persona=owner#report-suite-owner-cash-control-suite",
    });
    expect(plans[0].preview).toMatchObject({
      readinessLabel: "Ready for queue",
      reportNames: expect.arrayContaining(["Profit & Loss", "A/R Aging"]),
      triggerRuleTitles: expect.arrayContaining(["Cash runway risk"]),
      suiteTitles: expect.arrayContaining(["Owner cash control suite"]),
    });
  });

  it("applies company delivery settings to catalog plans", () => {
    const plans = getReportDeliveryPlans({
      persona: "owner",
      now: new Date("2026-06-16T10:00:00.000Z"),
      settings: [
        {
          subscriptionId: "owner-weekly-executive-delivery",
          enabled: false,
          cadenceOverride: "Daily at 8:00 AM",
          channelOverride: "Email only",
          formatOverride: "PDF digest",
          recipientsOverride: "Owner",
          deliveryGuardrailOverride: "Manual approval required",
          updatedAt: new Date("2026-06-16T09:30:00.000Z"),
        },
      ],
    });

    expect(plans[0]).toMatchObject({
      id: "owner-weekly-executive-delivery",
      enabled: false,
      status: "paused",
      settingsSource: "company",
      cadence: "Daily at 8:00 AM",
      // R12-01: the channel label is what the server really does (no Sheets unless live).
      channel: "Email with PDF and Excel attachments",
      format: "PDF digest",
      recipients: "Owner",
      deliveryGuardrail: "Manual approval required",
      settingsUpdatedAt: "2026-06-16T09:30:00.000Z",
    });
    expect(plans[0].nextRunAt).toBe("2026-06-17T08:00:00.000Z");
  });

  it("builds a notification payload for queued delivery", () => {
    const delivery = buildReportDeliveryNotificationInput({
      userId,
      companyId,
      subscriptionId: "owner-weekly-executive-delivery",
      now: new Date("2026-06-16T10:00:00.000Z"),
    });

    expect(delivery?.notification).toMatchObject({
      userId,
      companyId,
      type: "system",
      title: "Report delivery queued: Owner weekly executive delivery",
      priority: "normal",
      relatedEntityType: "report_delivery_subscription",
      actionUrl:
        "/reports?tab=balances&persona=owner#report-delivery-subscription-owner-weekly-executive-delivery",
    });
    expect(delivery?.notification.message).toContain("Management pack workbook");
    expect(delivery?.notification.message).toContain("Owner cash control suite");
    expect(delivery?.notification.scheduledFor?.toISOString()).toBe("2026-06-22T08:00:00.000Z");
  });

  it("builds a queued report delivery run snapshot", () => {
    const [plan] = getReportDeliveryPlans({
      persona: "owner",
      now: new Date("2026-06-16T10:00:00.000Z"),
    });

    const run = buildReportDeliveryRunInput({
      companyId,
      queuedBy: userId,
      plan,
      notificationId: "notification-1",
    });

    expect(run).toMatchObject({
      companyId,
      subscriptionId: "owner-weekly-executive-delivery",
      status: "queued",
      readinessStatus: "ready",
      notificationId: "notification-1",
      retriedFromRunId: null,
      errorMessage: null,
      queuedBy: userId,
      reportCount: plan.reportCount,
      readyReportCount: plan.readyReportCount,
      triggerRuleCount: plan.triggerRuleCount,
    });
    expect(run.scheduledFor.toISOString()).toBe("2026-06-22T08:00:00.000Z");
    expect(run.snapshot).toMatchObject({
      title: "Owner weekly executive delivery",
      reportSuites: expect.arrayContaining([
        expect.objectContaining({ id: "owner-cash-control-suite" }),
      ]),
      preview: expect.objectContaining({ readinessLabel: "Ready for queue" }),
    });
  });

  it("returns report delivery plans by persona", async () => {
    const res = await request(
      appWithRoutes(),
      "GET",
      `/api/companies/${companyId}/report-delivery/subscriptions?persona=freelancer`
    );

    expect(res.status).toBe(200);
    expect(res.body.subscriptions).toHaveLength(2);
    expect(res.body.subscriptions.map((item: any) => item.persona)).toEqual([
      "freelancer",
      "freelancer",
    ]);
    expect(res.body.subscriptions[0].href).toContain("#report-delivery-subscription-");
    expect(storage.getReportDeliverySubscriptionSettings).toHaveBeenCalledWith(companyId);
  });

  it("falls back to catalog delivery plans when optional delivery settings storage is unavailable", async () => {
    vi.mocked(storage.getReportDeliverySubscriptionSettings).mockRejectedValueOnce(
      missingOptionalReportDeliveryStorage("company_report_delivery_subscriptions")
    );

    const res = await request(
      appWithRoutes(),
      "GET",
      `/api/companies/${companyId}/report-delivery/subscriptions?persona=owner`
    );

    expect(res.status).toBe(200);
    expect(res.body.subscriptions).toHaveLength(2);
    expect(res.body.subscriptions[0]).toMatchObject({
      id: "owner-weekly-executive-delivery",
      persona: "owner",
      settingsSource: "catalog",
    });
  });

  it("returns recent report delivery runs by subscription", async () => {
    vi.mocked(storage.getReportDeliveryRuns).mockResolvedValue([
      {
        id: "run-1",
        companyId,
        subscriptionId: "owner-weekly-executive-delivery",
        status: "queued",
        readinessStatus: "ready",
        notificationId: "notification-1",
        retriedFromRunId: null,
        errorMessage: null,
        scheduledFor: new Date("2026-06-22T08:00:00.000Z"),
        queuedBy: userId,
        channel: "Google Sheets plus email summary",
        format: "Management pack workbook",
        recipients: "Owner",
        deliveryGuardrail: "Review guardrail",
        reportCount: 6,
        readyReportCount: 6,
        triggerRuleCount: 2,
        snapshot: {},
        createdAt: new Date("2026-06-16T10:00:00.000Z"),
        updatedAt: new Date("2026-06-16T10:00:00.000Z"),
      },
    ]);

    const res = await request(
      appWithRoutes(),
      "GET",
      `/api/companies/${companyId}/report-delivery/runs?subscriptionId=owner-weekly-executive-delivery&limit=5`
    );

    expect(res.status).toBe(200);
    expect(res.body.runs).toHaveLength(1);
    expect(res.body.runs[0]).toMatchObject({
      id: "run-1",
      subscriptionId: "owner-weekly-executive-delivery",
      status: "queued",
    });
    expect(storage.getReportDeliveryRuns).toHaveBeenCalledWith(companyId, {
      subscriptionId: "owner-weekly-executive-delivery",
      limit: 5,
    });
  });

  it("returns an empty run list when optional delivery run storage is unavailable", async () => {
    vi.mocked(storage.getReportDeliveryRuns).mockRejectedValueOnce(
      missingOptionalReportDeliveryStorage("company_report_delivery_runs")
    );

    const res = await request(
      appWithRoutes(),
      "GET",
      `/api/companies/${companyId}/report-delivery/runs?subscriptionId=owner-weekly-executive-delivery`
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ runs: [] });
  });

  it("returns report delivery scheduler health for the company", async () => {
    const scan = {
      id: "scan-1",
      companyId,
      status: "success",
      startedAt: new Date("2026-06-22T09:00:00.000Z"),
      finishedAt: new Date("2026-06-22T09:00:03.000Z"),
      scannedSubscriptions: 6,
      queuedRuns: 3,
      skippedPaused: 1,
      skippedSetup: 1,
      skippedNotDue: 1,
      skippedNoActor: 0,
      errors: 0,
      message: null,
      snapshot: {},
      createdAt: new Date("2026-06-22T09:00:03.000Z"),
    };
    vi.mocked(storage.getLatestReportDeliverySchedulerScan).mockResolvedValue(scan);
    vi.mocked(storage.getReportDeliverySchedulerScans).mockResolvedValue([scan]);

    const res = await request(
      appWithRoutes(),
      "GET",
      `/api/companies/${companyId}/report-delivery/scheduler-health?limit=3`
    );

    expect(res.status).toBe(200);
    expect(res.body.latestScan).toMatchObject({
      id: "scan-1",
      status: "success",
      queuedRuns: 3,
      skippedSetup: 1,
    });
    expect(res.body.recentScans).toHaveLength(1);
    expect(storage.getLatestReportDeliverySchedulerScan).toHaveBeenCalledWith(companyId);
    expect(storage.getReportDeliverySchedulerScans).toHaveBeenCalledWith(companyId, { limit: 3 });
  });

  it("returns empty scheduler health when optional scheduler storage is unavailable", async () => {
    vi.mocked(storage.getLatestReportDeliverySchedulerScan).mockRejectedValueOnce(
      missingOptionalReportDeliveryStorage("company_report_delivery_scheduler_scans")
    );
    vi.mocked(storage.getReportDeliverySchedulerScans).mockRejectedValueOnce(
      missingOptionalReportDeliveryStorage("company_report_delivery_scheduler_scans")
    );

    const res = await request(
      appWithRoutes(),
      "GET",
      `/api/companies/${companyId}/report-delivery/scheduler-health`
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ latestScan: null, recentScans: [] });
  });

  it("returns persisted report automation preferences for the current user and company", async () => {
    vi.mocked(storage.getReportAutomationPreferences).mockResolvedValue([
      {
        id: "preference-1",
        companyId,
        userId,
        persona: "owner",
        preferredDeliveryAutomationCommand: "queue",
        createdAt: new Date("2026-06-16T09:00:00.000Z"),
        updatedAt: new Date("2026-06-16T10:00:00.000Z"),
      },
    ]);

    const res = await request(
      appWithRoutes(),
      "GET",
      `/api/companies/${companyId}/report-delivery/preferences`
    );

    expect(res.status).toBe(200);
    expect(res.body.preferences).toHaveLength(1);
    expect(res.body.preferences[0]).toMatchObject({
      companyId,
      userId,
      persona: "owner",
      preferredDeliveryAutomationCommand: "queue",
    });
    expect(storage.getReportAutomationPreferences).toHaveBeenCalledWith(companyId, userId);
  });

  it("returns empty automation preferences when optional preference storage is unavailable", async () => {
    vi.mocked(storage.getReportAutomationPreferences).mockRejectedValueOnce(
      missingOptionalReportDeliveryStorage("company_report_automation_preferences")
    );

    const res = await request(
      appWithRoutes(),
      "GET",
      `/api/companies/${companyId}/report-delivery/preferences`
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ preferences: [] });
  });

  it("persists a report automation command preference for the current user and company", async () => {
    vi.mocked(storage.upsertReportAutomationPreference).mockResolvedValue({
      id: "preference-1",
      companyId,
      userId,
      persona: "accountant",
      preferredDeliveryAutomationCommand: "comparison",
      createdAt: new Date("2026-06-16T09:00:00.000Z"),
      updatedAt: new Date("2026-06-16T10:00:00.000Z"),
    });

    const res = await request(
      appWithRoutes(),
      "PATCH",
      `/api/companies/${companyId}/report-delivery/preferences/accountant`,
      { preferredDeliveryAutomationCommand: "comparison" }
    );

    expect(res.status).toBe(200);
    expect(storage.upsertReportAutomationPreference).toHaveBeenCalledWith({
      companyId,
      userId,
      persona: "accountant",
      preferredDeliveryAutomationCommand: "comparison",
    });
    expect(res.body.preference).toMatchObject({
      persona: "accountant",
      preferredDeliveryAutomationCommand: "comparison",
    });
  });

  it("rejects report automation preferences for unsupported personas", async () => {
    const res = await request(
      appWithRoutes(),
      "PATCH",
      `/api/companies/${companyId}/report-delivery/preferences/partner`,
      { preferredDeliveryAutomationCommand: "queue" }
    );

    expect(res.status).toBe(400);
    expect(res.body.message).toBe("persona must be owner, freelancer, or accountant");
    expect(storage.upsertReportAutomationPreference).not.toHaveBeenCalled();
  });

  it("updates company delivery settings", async () => {
    vi.mocked(storage.upsertReportDeliverySubscriptionSetting).mockResolvedValue({
      id: "setting-1",
      companyId,
      subscriptionId: "owner-weekly-executive-delivery",
      enabled: false,
      cadenceOverride: "Daily at 8:00 AM",
      channelOverride: null,
      formatOverride: null,
      recipientsOverride: null,
      deliveryGuardrailOverride: "Manual approval required",
      createdBy: userId,
      updatedBy: userId,
      createdAt: new Date("2026-06-16T09:00:00.000Z"),
      updatedAt: new Date("2026-06-16T10:00:00.000Z"),
    });

    const res = await request(
      appWithRoutes(),
      "PATCH",
      `/api/companies/${companyId}/report-delivery/subscriptions/owner-weekly-executive-delivery/settings`,
      {
        enabled: false,
        cadence: "Daily at 8:00 AM",
        channel: "Email only",
        format: "Executive PDF pack",
        recipients: "Owner and accountant",
        deliveryGuardrail: "Manual approval required",
      }
    );

    expect(res.status).toBe(200);
    expect(storage.upsertReportDeliverySubscriptionSetting).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId,
        subscriptionId: "owner-weekly-executive-delivery",
        enabled: false,
        cadenceOverride: "Daily at 8:00 AM",
        channelOverride: "Email only",
        formatOverride: "Executive PDF pack",
        recipientsOverride: "Owner and accountant",
        deliveryGuardrailOverride: "Manual approval required",
        createdBy: userId,
        updatedBy: userId,
      })
    );
    expect(res.body.subscription).toMatchObject({
      id: "owner-weekly-executive-delivery",
      enabled: false,
      status: "paused",
      settingsSource: "company",
    });
  });

  it("[R12-10] rejects a Google Sheets channel while the integration is unconfigured", async () => {
    const res = await request(
      appWithRoutes(),
      "PATCH",
      `/api/companies/${companyId}/report-delivery/subscriptions/owner-weekly-executive-delivery/settings`,
      { channel: "Email and Google Sheets" }
    );

    expect(res.status).toBe(422);
    expect(res.body.code).toBe("GOOGLE_SHEETS_NOT_CONFIGURED");
    expect(storage.upsertReportDeliverySubscriptionSetting).not.toHaveBeenCalled();
  });

  it("queues a report delivery notification for the current user", async () => {
    const res = await request(
      appWithRoutes(),
      "POST",
      `/api/companies/${companyId}/report-delivery/subscriptions/owner-weekly-executive-delivery/queue`
    );

    expect(res.status).toBe(201);
    expect(res.body.subscription.id).toBe("owner-weekly-executive-delivery");
    expect(res.body.notification.id).toBe("notification-1");
    expect(res.body.run.id).toBe("run-1");
    expect(createAndEmitNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        userId,
        companyId,
        relatedEntityType: "report_delivery_subscription",
        actionUrl:
          "/reports?tab=balances&persona=owner#report-delivery-subscription-owner-weekly-executive-delivery",
      })
    );
    expect(storage.createReportDeliveryRun).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId,
        subscriptionId: "owner-weekly-executive-delivery",
        queuedBy: userId,
        status: "queued",
        readinessStatus: "ready",
      })
    );
    // R12-01: the run is executed (rendered + emailed) and the notification reports the outcome.
    expect(executeReportDeliveryRun).toHaveBeenCalledWith(
      expect.objectContaining({ companyId, runId: "run-1" })
    );
    // T-1057: send-now takes its period from the real clock and stores that same clock.
    const sendCall = vi.mocked(executeReportDeliveryRun).mock.calls.at(-1)![0] as any;
    expect(sendCall.now).toBeInstanceOf(Date);
    expect(Math.abs(sendCall.now.getTime() - Date.now())).toBeLessThan(60_000);
    expect(vi.mocked(storage.createReportDeliveryRun).mock.calls.at(-1)![0].snapshot).toMatchObject(
      {
        periodClock: sendCall.now.toISOString(),
      }
    );
    expect(createAndEmitNotification).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Report delivery sent: Owner weekly executive delivery" })
    );
    expect(setRunNotification).toHaveBeenCalledWith(companyId, "run-1", "notification-1");
    expect(res.body.run.status).toBe("sent");
  });

  it("requires handoff acknowledgement before queueing after a failed delivery", async () => {
    vi.mocked(storage.getReportDeliveryRuns).mockResolvedValue([
      {
        id: "failed-run-1",
        companyId,
        subscriptionId: "owner-weekly-executive-delivery",
        status: "failed",
        readinessStatus: "ready",
        notificationId: null,
        retriedFromRunId: null,
        errorMessage: "Email provider down",
        scheduledFor: new Date("2026-06-22T08:00:00.000Z"),
        queuedBy: userId,
        channel: "Google Sheets plus email summary",
        format: "Management pack workbook",
        recipients: "Owner",
        deliveryGuardrail: "Review guardrail",
        reportCount: 6,
        readyReportCount: 6,
        triggerRuleCount: 2,
        snapshot: {},
        createdAt: new Date("2026-06-22T09:00:00.000Z"),
        updatedAt: new Date("2026-06-22T09:00:00.000Z"),
      },
    ]);

    const blocked = await request(
      appWithRoutes(),
      "POST",
      `/api/companies/${companyId}/report-delivery/subscriptions/owner-weekly-executive-delivery/queue`
    );

    expect(blocked.status).toBe(409);
    expect(blocked.body.message).toBe("Report delivery has unresolved handoff gaps");
    expect(blocked.body.handoffReview).toMatchObject({
      gap: "delivery-gaps",
      latestRunId: "failed-run-1",
      detail: "Email provider down",
    });
    expect(createAndEmitNotification).not.toHaveBeenCalled();
    expect(storage.createReportDeliveryRun).not.toHaveBeenCalled();

    const acknowledged = await request(
      appWithRoutes(),
      "POST",
      `/api/companies/${companyId}/report-delivery/subscriptions/owner-weekly-executive-delivery/queue`,
      { acknowledgeHandoffGaps: true }
    );

    expect(acknowledged.status).toBe(201);
    expect(acknowledged.body.subscription.id).toBe("owner-weekly-executive-delivery");
    expect(storage.createReportDeliveryRun).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId,
        subscriptionId: "owner-weekly-executive-delivery",
        status: "queued",
      })
    );
  });

  it("reports the executed run status when the in-app notification fails", async () => {
    // R12-01: the notification is an extra signal, never the delivery itself.
    vi.mocked(createAndEmitNotification).mockRejectedValueOnce(new Error("Socket down"));
    vi.mocked(executeReportDeliveryRun).mockResolvedValueOnce({
      id: "run-1",
      status: "failed",
      errorMessage: "Email provider down",
    } as any);

    const res = await request(
      appWithRoutes(),
      "POST",
      `/api/companies/${companyId}/report-delivery/subscriptions/owner-weekly-executive-delivery/queue`
    );

    expect(res.status).toBe(201);
    expect(res.body.run).toMatchObject({ status: "failed", errorMessage: "Email provider down" });
    expect(storage.createReportDeliveryRun).toHaveBeenCalledTimes(1);
  });

  it("retries failed report delivery runs", async () => {
    vi.mocked(storage.getReportDeliveryRun).mockResolvedValue({
      id: "failed-run-1",
      companyId,
      subscriptionId: "owner-weekly-executive-delivery",
      status: "failed",
      readinessStatus: "ready",
      notificationId: null,
      retriedFromRunId: null,
      errorMessage: "Email provider down",
      scheduledFor: new Date("2026-06-22T08:00:00.000Z"),
      queuedBy: userId,
      channel: "Google Sheets plus email summary",
      format: "Management pack workbook",
      recipients: "Owner",
      deliveryGuardrail: "Review guardrail",
      reportCount: 6,
      readyReportCount: 6,
      triggerRuleCount: 2,
      snapshot: {},
      createdAt: new Date("2026-06-22T09:00:00.000Z"),
      updatedAt: new Date("2026-06-22T09:00:00.000Z"),
    });

    const res = await request(
      appWithRoutes(),
      "POST",
      `/api/companies/${companyId}/report-delivery/runs/failed-run-1/retry`
    );

    expect(res.status).toBe(201);
    expect(res.body.retriedFromRun.id).toBe("failed-run-1");
    expect(res.body.run.id).toBe("run-1");
    expect(storage.createReportDeliveryRun).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId,
        subscriptionId: "owner-weekly-executive-delivery",
        retriedFromRunId: "failed-run-1",
        queuedBy: userId,
        status: "queued",
      })
    );
  });

  it("retries with the original run's period clock and stores it on the retry", async () => {
    vi.mocked(storage.getReportDeliveryRun).mockResolvedValue({
      id: "failed-run-1",
      companyId,
      subscriptionId: "owner-weekly-executive-delivery",
      status: "failed",
      readinessStatus: "ready",
      notificationId: null,
      retriedFromRunId: null,
      errorMessage: "Email provider down",
      scheduledFor: new Date("2026-06-22T08:00:00.000Z"),
      queuedBy: userId,
      channel: "Google Sheets plus email summary",
      format: "Management pack workbook",
      recipients: "Owner",
      deliveryGuardrail: "Review guardrail",
      reportCount: 6,
      readyReportCount: 6,
      triggerRuleCount: 2,
      snapshot: { periodClock: "2026-06-22T08:00:00.000Z" },
      createdAt: new Date("2026-06-24T09:00:00.000Z"),
      updatedAt: new Date("2026-06-24T09:00:00.000Z"),
    } as any);

    const res = await request(
      appWithRoutes(),
      "POST",
      `/api/companies/${companyId}/report-delivery/runs/failed-run-1/retry`
    );

    expect(res.status).toBe(201);
    expect(executeReportDeliveryRun).toHaveBeenCalledWith(
      expect.objectContaining({ now: new Date("2026-06-22T08:00:00.000Z") })
    );
    expect(storage.createReportDeliveryRun).toHaveBeenCalledWith(
      expect.objectContaining({
        retriedFromRunId: "failed-run-1",
        snapshot: expect.objectContaining({ periodClock: "2026-06-22T08:00:00.000Z" }),
      })
    );
  });

  it("rejects retrying report delivery runs that are not failed", async () => {
    vi.mocked(storage.getReportDeliveryRun).mockResolvedValue({
      id: "queued-run-1",
      companyId,
      subscriptionId: "owner-weekly-executive-delivery",
      status: "queued",
      readinessStatus: "ready",
      notificationId: "notification-1",
      retriedFromRunId: null,
      errorMessage: null,
      scheduledFor: new Date("2026-06-22T08:00:00.000Z"),
      queuedBy: userId,
      channel: "Google Sheets plus email summary",
      format: "Management pack workbook",
      recipients: "Owner",
      deliveryGuardrail: "Review guardrail",
      reportCount: 6,
      readyReportCount: 6,
      triggerRuleCount: 2,
      snapshot: {},
      createdAt: new Date("2026-06-22T09:00:00.000Z"),
      updatedAt: new Date("2026-06-22T09:00:00.000Z"),
    });

    const res = await request(
      appWithRoutes(),
      "POST",
      `/api/companies/${companyId}/report-delivery/runs/queued-run-1/retry`
    );

    expect(res.status).toBe(409);
    expect(res.body.message).toBe("Only failed or blocked report delivery runs can be retried");
    expect(createAndEmitNotification).not.toHaveBeenCalled();
    expect(storage.createReportDeliveryRun).not.toHaveBeenCalled();
  });

  it("does not queue paused report delivery subscriptions", async () => {
    vi.mocked(storage.getReportDeliverySubscriptionSettings).mockResolvedValue([
      {
        id: "setting-1",
        companyId,
        subscriptionId: "owner-weekly-executive-delivery",
        enabled: false,
        cadenceOverride: null,
        channelOverride: null,
        formatOverride: null,
        recipientsOverride: null,
        deliveryGuardrailOverride: null,
        createdBy: userId,
        updatedBy: userId,
        createdAt: new Date("2026-06-16T09:00:00.000Z"),
        updatedAt: new Date("2026-06-16T10:00:00.000Z"),
      },
    ]);

    const res = await request(
      appWithRoutes(),
      "POST",
      `/api/companies/${companyId}/report-delivery/subscriptions/owner-weekly-executive-delivery/queue`
    );

    expect(res.status).toBe(409);
    expect(res.body.message).toBe("Report delivery subscription is paused");
    expect(createAndEmitNotification).not.toHaveBeenCalled();
    expect(storage.createReportDeliveryRun).not.toHaveBeenCalled();
  });

  it("answers 404 (not 403) for users without company access", async () => {
    vi.mocked(storage.hasCompanyAccess).mockResolvedValue(false);

    const res = await request(
      appWithRoutes(),
      "POST",
      `/api/companies/${companyId}/report-delivery/subscriptions/owner-weekly-executive-delivery/queue`
    );

    expect(res.status).toBe(404);
    expect(createAndEmitNotification).not.toHaveBeenCalled();
  });
});

describe("T-1057 a retry keeps the scheduler's place", () => {
  const subscriptionId = "owner-weekly-executive-delivery";

  beforeEach(() => {
    vi.mocked(storage.hasCompanyAccess).mockResolvedValue(true);
    vi.mocked(storage.createReportDeliveryRun).mockClear();
    vi.mocked(executeReportDeliveryRun).mockClear();
    vi.mocked(createAndEmitNotification).mockClear();
  });

  function settingsFor(cadence: string) {
    return [
      {
        subscriptionId,
        enabled: true,
        cadenceOverride: cadence,
        channelOverride: null,
        formatOverride: null,
        recipientsOverride: null,
        deliveryGuardrailOverride: null,
        updatedAt: new Date("2026-01-01T00:00:00.000Z"),
      },
    ] as any;
  }

  function failedRunRow(over: Record<string, unknown>) {
    return {
      id: "failed-run",
      companyId,
      subscriptionId,
      status: "failed",
      readinessStatus: "ready",
      notificationId: null,
      retriedFromRunId: null,
      errorMessage: "Email provider down",
      blockedReason: null,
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
      ...over,
    } as any;
  }

  /** Retries `failed` at `retryAt`; `latest` is the subscription's latest run's scheduledFor. */
  async function retry(opts: {
    cadence: string;
    failed: any;
    latest: string;
    retryAt: string;
    retryStatus?: "sent" | "failed";
  }) {
    vi.mocked(storage.getReportDeliverySubscriptionSettings).mockResolvedValue(
      settingsFor(opts.cadence)
    );
    vi.mocked(storage.getReportDeliveryRun).mockResolvedValue(opts.failed);
    vi.mocked(storage.getLatestReportDeliveryRunScheduledFor).mockResolvedValue(
      new Date(opts.latest)
    );
    if (opts.retryStatus === "failed") {
      vi.mocked(executeReportDeliveryRun).mockResolvedValueOnce({
        id: "run-1",
        status: "failed",
      } as any);
    }
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(opts.retryAt));
    try {
      const res = await request(
        appWithRoutes(),
        "POST",
        `/api/companies/${companyId}/report-delivery/runs/${opts.failed.id}/retry`
      );
      expect(res.body).toMatchObject({ run: expect.anything() });
      expect(res.status).toBe(201);
    } finally {
      vi.useRealTimers();
    }
    const created = vi.mocked(storage.createReportDeliveryRun).mock.calls.at(-1)![0] as any;
    const executed = vi.mocked(executeReportDeliveryRun).mock.calls.at(-1)![0] as any;
    return { created, executed, period: deliveryPeriod(opts.cadence, executed.now) };
  }

  /** What the scheduler does with the retry as the subscription's latest run. */
  function scan(cadence: string, latest: { scheduledFor: Date; status: string }, now: string) {
    const plan = getReportDeliveryPlans({
      persona: "owner",
      now: new Date(now),
      settings: settingsFor(cadence),
    }).find((p) => p.id === subscriptionId)!;
    const decision = getReportDeliveryScheduleDecision(plan, latest as any, new Date(now));
    const held =
      decision.shouldQueue &&
      buildReportDeliveryHandoffReview({
        plan,
        latestRun: {
          id: "latest",
          status: latest.status,
          readinessStatus: "ready",
          errorMessage: null,
          blockedReason: null,
          readyReportCount: plan.readyReportCount,
          reportCount: plan.reportCount,
        } as any,
      }) !== null;
    const period = decision.shouldQueue
      ? deliveryPeriod(cadence, deliveryPeriodClock(cadence, decision, new Date(now)))
      : null;
    return { decision, held, period };
  }

  it("Jun 1 monthly run fails, Jul 1 is held, a Jul 8 retry sends May, then June goes once", async () => {
    const failed = failedRunRow({
      scheduledFor: new Date("2026-06-01T08:00:00.000Z"),
      snapshot: { periodClock: "2026-06-01T08:00:00.000Z" },
    });
    // While the failed run is latest the Jul 1 window is held.
    const before = scan(
      "Monthly",
      { scheduledFor: failed.scheduledFor, status: "failed" },
      "2026-07-01T09:00:00.000Z"
    );
    expect(before.decision.shouldQueue).toBe(true);
    expect(before.held).toBe(true);

    const r = await retry({
      cadence: "Monthly",
      failed,
      latest: "2026-06-01T08:00:00.000Z",
      retryAt: "2026-07-08T09:00:00.000Z",
    });
    expect(r.period).toEqual({ from: "2026-05-01", to: "2026-05-31" });
    expect(r.created.scheduledFor).toEqual(new Date("2026-06-01T08:00:00.000Z"));

    const next = scan(
      "Monthly",
      { scheduledFor: r.created.scheduledFor, status: "sent" },
      "2026-07-08T10:00:00.000Z"
    );
    expect(next.decision).toMatchObject({
      shouldQueue: true,
      scheduledFor: new Date("2026-07-01T08:00:00.000Z"),
    });
    expect(next.held).toBe(false);
    expect(next.period).toEqual({ from: "2026-06-01", to: "2026-06-30" });

    // June went out: the scan after that sends nothing until August.
    const june = { scheduledFor: next.decision.scheduledFor, status: "sent" };
    expect(scan("Monthly", june, "2026-07-08T11:00:00.000Z").decision.shouldQueue).toBe(false);
    expect(scan("Monthly", june, "2026-08-01T09:00:00.000Z").decision.shouldQueue).toBe(true);
  });

  it("retrying an old failed run after newer ones went out does not resend or skip a window", async () => {
    const failed = failedRunRow({
      id: "old-failed",
      scheduledFor: new Date("2026-03-01T08:00:00.000Z"),
      snapshot: { periodClock: "2026-03-01T08:00:00.000Z" },
    });
    const r = await retry({
      cadence: "Monthly",
      failed,
      latest: "2026-05-01T08:00:00.000Z",
      retryAt: "2026-06-10T09:00:00.000Z",
    });
    expect(r.period).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(r.created.scheduledFor).toEqual(new Date("2026-05-01T08:00:00.000Z"));
    const jun = scan(
      "Monthly",
      { scheduledFor: r.created.scheduledFor, status: "sent" },
      "2026-06-10T10:00:00.000Z"
    );
    expect(jun.decision.scheduledFor).toEqual(new Date("2026-06-01T08:00:00.000Z"));
    expect(
      scan(
        "Monthly",
        { scheduledFor: jun.decision.scheduledFor, status: "sent" },
        "2026-06-10T11:00:00.000Z"
      ).decision.shouldQueue
    ).toBe(false);
  });

  it("retrying a manual send keeps the next scheduled window", async () => {
    const failed = failedRunRow({
      id: "manual",
      scheduledFor: new Date("2026-06-12T09:00:00.000Z"),
      createdAt: new Date("2026-06-12T09:00:00.100Z"),
      snapshot: { periodClock: "2026-06-12T09:00:00.100Z" },
    });
    const r = await retry({
      cadence: "Monthly",
      failed,
      latest: "2026-06-12T09:00:00.000Z",
      retryAt: "2026-07-08T09:00:00.000Z",
    });
    expect(r.period).toEqual({ from: "2026-05-01", to: "2026-05-31" });
    const next = scan(
      "Monthly",
      { scheduledFor: r.created.scheduledFor, status: "sent" },
      "2026-07-08T10:00:00.000Z"
    );
    expect(next.decision.scheduledFor).toEqual(new Date("2026-07-01T08:00:00.000Z"));
  });

  it("a retry of a retry keeps the original window and period", async () => {
    const failedRetry = failedRunRow({
      id: "retry-1",
      retriedFromRunId: "failed-run",
      scheduledFor: new Date("2026-06-01T08:00:00.000Z"),
      createdAt: new Date("2026-07-08T09:00:00.000Z"),
      snapshot: { periodClock: "2026-06-01T08:00:00.000Z" },
    });
    const r = await retry({
      cadence: "Monthly",
      failed: failedRetry,
      latest: "2026-06-01T08:00:00.000Z",
      retryAt: "2026-07-20T09:00:00.000Z",
    });
    expect(r.period).toEqual({ from: "2026-05-01", to: "2026-05-31" });
    expect(r.created.scheduledFor).toEqual(new Date("2026-06-01T08:00:00.000Z"));
    expect(r.created.snapshot.periodClock).toBe("2026-06-01T08:00:00.000Z");
  });

  it("a retry that fails again leaves the next window held for review", async () => {
    const failed = failedRunRow({
      scheduledFor: new Date("2026-06-01T08:00:00.000Z"),
      snapshot: { periodClock: "2026-06-01T08:00:00.000Z" },
    });
    const r = await retry({
      cadence: "Monthly",
      failed,
      latest: "2026-06-01T08:00:00.000Z",
      retryAt: "2026-07-08T09:00:00.000Z",
      retryStatus: "failed",
    });
    const next = scan(
      "Monthly",
      { scheduledFor: r.created.scheduledFor, status: "failed" },
      "2026-07-08T10:00:00.000Z"
    );
    expect(next.decision.shouldQueue).toBe(true);
    expect(next.held).toBe(true);
  });

  it("weekly: a retry mid-month does not skip the held Monday", async () => {
    const failed = failedRunRow({
      scheduledFor: new Date("2026-06-01T08:00:00.000Z"),
      snapshot: { periodClock: "2026-06-01T08:00:00.000Z" },
    });
    const r = await retry({
      cadence: "Weekly on Monday",
      failed,
      latest: "2026-06-01T08:00:00.000Z",
      retryAt: "2026-06-12T09:00:00.000Z",
    });
    expect(r.period).toEqual({ from: "2026-06-01", to: "2026-06-01" });
    const next = scan(
      "Weekly on Monday",
      { scheduledFor: r.created.scheduledFor, status: "sent" },
      "2026-06-12T10:00:00.000Z"
    );
    expect(next.decision.scheduledFor).toEqual(new Date("2026-06-08T08:00:00.000Z"));
    expect(next.held).toBe(false);
  });

  it("a same-day retry leaves the next window where it was", async () => {
    const failed = failedRunRow({
      scheduledFor: new Date("2026-06-22T08:00:00.000Z"),
      snapshot: { periodClock: "2026-06-22T08:00:00.000Z" },
    });
    const r = await retry({
      cadence: "Weekly on Monday",
      failed,
      latest: "2026-06-22T08:00:00.000Z",
      retryAt: "2026-06-22T11:00:00.000Z",
    });
    const next = scan(
      "Weekly on Monday",
      { scheduledFor: r.created.scheduledFor, status: "sent" },
      "2026-06-22T12:00:00.000Z"
    );
    expect(next.decision).toMatchObject({
      shouldQueue: false,
      scheduledFor: new Date("2026-06-29T08:00:00.000Z"),
    });
  });

  it("reads only the retried subscription's latest run, company-scoped", async () => {
    const failed = failedRunRow({ scheduledFor: new Date("2026-06-01T08:00:00.000Z") });
    await retry({
      cadence: "Monthly",
      failed,
      latest: "2026-06-01T08:00:00.000Z",
      retryAt: "2026-07-08T09:00:00.000Z",
    });
    expect(storage.getLatestReportDeliveryRunScheduledFor).toHaveBeenCalledWith(
      companyId,
      subscriptionId
    );
  });
});
