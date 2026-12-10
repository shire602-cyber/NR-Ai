import { createLogger } from "../config/logger";
import { storage } from "../storage";
import { createAndEmitNotification } from "./socket.service";
import {
  buildReportDeliveryHandoffReview,
  buildReportDeliveryNotificationForPlan,
  buildReportDeliveryRunInput,
  cadenceKind,
  cadenceWindowIsDue,
  estimateReportDeliveryNextRun,
  getReportDeliveryPlans,
  latestReportDeliveryWindowStart,
  readReportDeliveryPeriodClock,
  type ReportDeliveryHandoffReview,
  type ReportDeliveryPlan,
} from "./report-delivery.service";
import type { CompanyReportDeliveryRun } from "../../shared/schema";
import type { ReportDeliveryRunSummary } from "../storage/types";
import {
  executeReportDeliveryRun,
  recoverInterruptedReportDeliveryRuns,
  setRunNotification,
} from "./report-render/delivery";

const log = createLogger("report-delivery-scheduler");

export type ReportDeliveryScheduleSkipReason = "paused" | "setup" | "not_due";

export interface ReportDeliveryScheduleDecision {
  shouldQueue: boolean;
  reason: "due" | ReportDeliveryScheduleSkipReason;
  scheduledFor: Date;
  /** True when older windows were missed and skipped: only the latest due window is queued. */
  skippedWindows?: boolean;
}

export interface ReportDeliverySchedulerResult {
  scannedCompanies: number;
  scannedSubscriptions: number;
  queuedRuns: number;
  skippedPaused: number;
  skippedSetup: number;
  skippedNotDue: number;
  skippedHandoff: number;
  skippedNoActor: number;
  errors: number;
}

interface CompanyReportDeliverySchedulerScanResult {
  status: "success" | "error";
  startedAt: Date;
  finishedAt: Date;
  scannedSubscriptions: number;
  queuedRuns: number;
  skippedPaused: number;
  skippedSetup: number;
  skippedNotDue: number;
  skippedHandoff: number;
  skippedNoActor: number;
  errors: number;
  message: string | null;
  queuedSubscriptionIds: string[];
  dueSubscriptionIds: string[];
  skippedSubscriptionIds: Record<
    ReportDeliveryScheduleSkipReason | "handoff" | "no_actor",
    string[]
  >;
  handoffReviews: Array<ReportDeliveryHandoffReview & { subscriptionId: string }>;
}

function emptyResult(): ReportDeliverySchedulerResult {
  return {
    scannedCompanies: 0,
    scannedSubscriptions: 0,
    queuedRuns: 0,
    skippedPaused: 0,
    skippedSetup: 0,
    skippedNotDue: 0,
    skippedHandoff: 0,
    skippedNoActor: 0,
    errors: 0,
  };
}

function emptyCompanyScanResult(startedAt = new Date()): CompanyReportDeliverySchedulerScanResult {
  return {
    status: "success",
    startedAt,
    finishedAt: startedAt,
    scannedSubscriptions: 0,
    queuedRuns: 0,
    skippedPaused: 0,
    skippedSetup: 0,
    skippedNotDue: 0,
    skippedHandoff: 0,
    skippedNoActor: 0,
    errors: 0,
    message: null,
    queuedSubscriptionIds: [],
    dueSubscriptionIds: [],
    skippedSubscriptionIds: {
      paused: [],
      setup: [],
      not_due: [],
      handoff: [],
      no_actor: [],
    },
    handoffReviews: [],
  };
}

function addCompanyScanResult(
  result: ReportDeliverySchedulerResult,
  companyResult: CompanyReportDeliverySchedulerScanResult
) {
  result.scannedSubscriptions += companyResult.scannedSubscriptions;
  result.queuedRuns += companyResult.queuedRuns;
  result.skippedPaused += companyResult.skippedPaused;
  result.skippedSetup += companyResult.skippedSetup;
  result.skippedNotDue += companyResult.skippedNotDue;
  result.skippedHandoff += companyResult.skippedHandoff;
  result.skippedNoActor += companyResult.skippedNoActor;
  result.errors += companyResult.errors;
}

export function getReportDeliveryScheduleDecision(
  plan: ReportDeliveryPlan,
  latestRun: Pick<CompanyReportDeliveryRun, "scheduledFor"> | null | undefined,
  now = new Date()
): ReportDeliveryScheduleDecision {
  if (!plan.enabled || plan.status === "paused") {
    return {
      shouldQueue: false,
      reason: "paused",
      scheduledFor: new Date(plan.nextRunAt),
    };
  }

  if (plan.status !== "ready") {
    return {
      shouldQueue: false,
      reason: "setup",
      scheduledFor: new Date(plan.nextRunAt),
    };
  }

  if (!latestRun) {
    return cadenceWindowIsDue(plan.cadence, now)
      ? { shouldQueue: true, reason: "due", scheduledFor: now }
      : {
          shouldQueue: false,
          reason: "not_due",
          scheduledFor: new Date(plan.nextRunAt),
        };
  }

  const latestScheduledFor = new Date(latestRun.scheduledFor);
  const nextScheduledFor = estimateReportDeliveryNextRun(
    { cadence: plan.cadence },
    latestScheduledFor
  );

  if (nextScheduledFor > now) {
    return { shouldQueue: false, reason: "not_due", scheduledFor: nextScheduledFor };
  }

  // T-1053: after a long pause send only the latest window that has come due, not one
  // back-dated pack per scan. The window just after the last run is the usual case.
  const latestDue = latestReportDeliveryWindowStart(plan.cadence, now);
  if (latestDue && latestDue > nextScheduledFor) {
    return { shouldQueue: true, reason: "due", scheduledFor: latestDue, skippedWindows: true };
  }
  return { shouldQueue: true, reason: "due", scheduledFor: nextScheduledFor };
}

/**
 * The clock the executor derives the pack period from. Month-based cadences (month-end,
 * monthly, tax-deadline) report the month their window belongs to, so a late scan uses the
 * window's own time; a first-ever run uses the window that opened on the scan's day.
 * Other cadences are month to date: the scan time, or the window time after skipped windows.
 */
export function deliveryPeriodClock(
  cadence: string,
  decision: Pick<ReportDeliveryScheduleDecision, "scheduledFor" | "skippedWindows">,
  now: Date
): Date {
  const kind = cadenceKind(cadence);
  if (kind === "month-end" || kind === "monthly" || kind === "tax-deadline") {
    return latestReportDeliveryWindowStart(cadence, decision.scheduledFor) ?? now;
  }
  return decision.skippedWindows ? decision.scheduledFor : now;
}

/**
 * T-1055: the claim key of a scheduled run: the subscription plus the window it is for. The
 * window is normalised to its start on the cadence grid, so two scans a minute apart (a
 * first-ever run is queued with the scan time as its `scheduledFor`) still name the same key.
 */
export function scheduledRunClaim(
  subscriptionId: string,
  cadence: string,
  scheduledFor: Date
): { claimKey: string; windowStart: Date } {
  const windowStart = latestReportDeliveryWindowStart(cadence, scheduledFor) ?? scheduledFor;
  return {
    claimKey: `scheduled:${subscriptionId}:${windowStart.toISOString()}`,
    windowStart,
  };
}

const MAX_RETRY_CHAIN = 25;

/**
 * The clock a retry gives the executor so it covers the period its original run covered.
 * A retry's own `scheduledFor` is the retry time, so the chain is followed through
 * `retriedFromRunId` to the first run. That run's period came from: its window time when it was
 * queued for a known window (`scheduledFor` exactly on the cadence grid, month-based cadences
 * only), otherwise the time it was created (the scan or send time). Returns undefined (keep the
 * real clock) when the chain cannot be followed. A scan-time run from a cadence that was edited
 * since is read with the current cadence: nothing stored proves the old one.
 */
export async function retryPeriodClock(
  cadence: string,
  failedRun: Pick<
    CompanyReportDeliveryRun,
    "id" | "scheduledFor" | "createdAt" | "retriedFromRunId" | "snapshot"
  >,
  loadRun: (
    runId: string
  ) => Promise<
    | Pick<
        CompanyReportDeliveryRun,
        "id" | "scheduledFor" | "createdAt" | "retriedFromRunId" | "snapshot"
      >
    | undefined
  >
): Promise<Date | undefined> {
  // Runs queued since T-1057 store the exact clock; use it from the run itself or the first
  // ancestor that has it. Older runs fall back to the inference below.
  let root = failedRun;
  const seen = new Set<string>([root.id]);
  for (let hops = 0; ; hops += 1) {
    const stored = readReportDeliveryPeriodClock(root.snapshot);
    if (stored) return stored;
    if (!root.retriedFromRunId) break;
    if (hops >= MAX_RETRY_CHAIN || seen.has(root.retriedFromRunId)) {
      log.warn({ runId: failedRun.id }, "Retry period chain could not be followed; using today");
      return undefined;
    }
    const parent = await loadRun(root.retriedFromRunId);
    if (!parent) {
      log.warn({ runId: failedRun.id }, "Retried run is missing; using today for the period");
      return undefined;
    }
    seen.add(parent.id);
    root = parent;
  }
  const scheduledFor = new Date(root.scheduledFor);
  const createdAt = new Date(root.createdAt);
  const kind = cadenceKind(cadence);
  const monthBased = kind === "month-end" || kind === "monthly" || kind === "tax-deadline";
  const windowStart = monthBased ? latestReportDeliveryWindowStart(cadence, scheduledFor) : null;
  if (windowStart && windowStart.getTime() === scheduledFor.getTime()) {
    return deliveryPeriodClock(cadence, { scheduledFor }, createdAt);
  }
  return createdAt;
}

function countSkip(
  result: Pick<ReportDeliverySchedulerResult, "skippedPaused" | "skippedSetup" | "skippedNotDue">,
  reason: ReportDeliveryScheduleSkipReason
) {
  if (reason === "paused") result.skippedPaused += 1;
  if (reason === "setup") result.skippedSetup += 1;
  if (reason === "not_due") result.skippedNotDue += 1;
}

function latestRunForSubscription(
  runs: ReportDeliveryRunSummary[],
  subscriptionId: string
): ReportDeliveryRunSummary | null {
  return runs.find((run) => run.subscriptionId === subscriptionId) ?? null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown scheduler error";
}

async function recordCompanySchedulerScan(
  companyId: string,
  companyResult: CompanyReportDeliverySchedulerScanResult
) {
  try {
    await storage.createReportDeliverySchedulerScan({
      companyId,
      status: companyResult.status,
      startedAt: companyResult.startedAt,
      finishedAt: companyResult.finishedAt,
      scannedSubscriptions: companyResult.scannedSubscriptions,
      queuedRuns: companyResult.queuedRuns,
      skippedPaused: companyResult.skippedPaused,
      skippedSetup: companyResult.skippedSetup,
      skippedNotDue: companyResult.skippedNotDue,
      skippedNoActor: companyResult.skippedNoActor,
      errors: companyResult.errors,
      message: companyResult.message,
      snapshot: {
        dueSubscriptionIds: companyResult.dueSubscriptionIds,
        queuedSubscriptionIds: companyResult.queuedSubscriptionIds,
        skippedSubscriptionIds: companyResult.skippedSubscriptionIds,
        handoffReviews: companyResult.handoffReviews,
        skippedHandoff: companyResult.skippedHandoff,
      },
    });
  } catch (err) {
    log.error({ err, companyId }, "Failed to persist report delivery scheduler scan telemetry");
  }
}

async function recoverInterruptedReportDeliveries(companyId: string, now: Date) {
  try {
    await recoverInterruptedReportDeliveryRuns(companyId, now);
  } catch (err) {
    log.error({ err, companyId }, "Failed to recover interrupted report delivery runs");
  }
}

export async function scanDueReportDeliveries(
  now = new Date()
): Promise<ReportDeliverySchedulerResult> {
  const result = emptyResult();
  const companies = await storage.getAllCompanies();
  result.scannedCompanies = companies.length;

  const automations = await import("../platform/company-automations");
  const switchedOff = await automations.companiesWithAutomationOff("reportDeliveries");
  for (const company of companies) {
    if (switchedOff.has(company.id) || !(await automations.automationWritesAllowed(company.id))) {
      continue;
    }
    const companyResult = emptyCompanyScanResult(now);
    try {
      // A run cut off by a crash after it was claimed is made visible (failed) and so holds its
      // subscription; it is never re-sent from here.
      await recoverInterruptedReportDeliveries(company.id, now);
      const settings = await storage.getReportDeliverySubscriptionSettings(company.id);
      const plans = getReportDeliveryPlans({ now, settings });
      const recentRuns = await storage.getRecentReportDeliveryRunSummaries(company.id, {
        limit: 200,
      });
      let actorUserId: string | null | undefined;

      for (const plan of plans) {
        companyResult.scannedSubscriptions += 1;
        const latestRun = latestRunForSubscription(recentRuns, plan.id);
        const decision = getReportDeliveryScheduleDecision(plan, latestRun, now);

        if (!decision.shouldQueue) {
          if (decision.reason !== "due") {
            countSkip(companyResult, decision.reason);
            companyResult.skippedSubscriptionIds[decision.reason].push(plan.id);
          }
          continue;
        }

        companyResult.dueSubscriptionIds.push(plan.id);
        const handoffReview = buildReportDeliveryHandoffReview({
          plan,
          latestRun,
        });
        if (handoffReview) {
          companyResult.skippedHandoff += 1;
          companyResult.skippedSubscriptionIds.handoff.push(plan.id);
          companyResult.handoffReviews.push({
            subscriptionId: plan.id,
            ...handoffReview,
          });
          continue;
        }

        if (actorUserId === undefined) {
          actorUserId = await storage.resolveCompanyActorUserId(company.id);
        }

        if (!actorUserId) {
          companyResult.skippedNoActor += 1;
          companyResult.skippedSubscriptionIds.no_actor.push(plan.id);
          continue;
        }

        let createdRunId: string | null = null;
        const periodClock = deliveryPeriodClock(plan.cadence, decision, now);
        const { claimKey, windowStart } = scheduledRunClaim(
          plan.id,
          plan.cadence,
          decision.scheduledFor
        );
        try {
          // T-1055: claim the window (insert its run) before rendering or emailing anything. Only
          // the scan that wins the claim sends; a scan on another instance, a retry that got in
          // first or an earlier scan of the same window finds it taken and moves on.
          const claim = await storage.claimReportDeliveryRun({
            kind: "scheduled",
            run: {
              ...buildReportDeliveryRunInput({
                companyId: company.id,
                queuedBy: actorUserId,
                plan,
                scheduledFor: decision.scheduledFor,
                periodClock,
              }),
              claimKey,
            },
            expectedLatestRunId: latestRun?.id ?? null,
            // Newest first, so the first summary is the newest run the scan read.
            newestRunSeenAt: recentRuns[0]?.createdAt ?? null,
            windowStart,
          });
          if (claim.outcome !== "claimed") {
            log.info(
              { companyId: company.id, subscriptionId: plan.id, claimKey, outcome: claim.outcome },
              "Scheduled report delivery already claimed; not sending again"
            );
            continue;
          }
          const queuedRun = claim.run;
          createdRunId = queuedRun.id;

          // W5-A (R12-01): render the pack and email it; the run records what happened.
          const executed = await executeReportDeliveryRun({
            companyId: company.id,
            runId: queuedRun.id,
            plan,
            now: periodClock,
          });
          companyResult.queuedRuns += 1;
          companyResult.queuedSubscriptionIds.push(plan.id);
          try {
            const notification = await createAndEmitNotification(
              buildReportDeliveryNotificationForPlan({
                userId: actorUserId,
                companyId: company.id,
                plan,
                scheduledFor: decision.scheduledFor,
                run: executed,
              })
            );
            if (notification?.id) {
              await setRunNotification(company.id, executed.id, notification.id);
            }
          } catch (notifyErr) {
            log.warn(
              { err: notifyErr, companyId: company.id, subscriptionId: plan.id },
              "Scheduled report delivery notification failed"
            );
          }
        } catch (err) {
          const message = errorMessage(err);
          companyResult.status = "error";
          companyResult.errors += 1;
          companyResult.message = companyResult.message ?? message;
          log.error(
            { err, companyId: company.id, subscriptionId: plan.id },
            "Failed to queue scheduled report delivery"
          );

          try {
            // The executor records its own failures on the run it was given; only a run
            // that was never created needs a failed row here.
            if (!createdRunId)
              await storage.claimReportDeliveryRun({
                kind: "scheduled",
                run: {
                  ...buildReportDeliveryRunInput({
                    companyId: company.id,
                    queuedBy: actorUserId,
                    plan,
                    status: "failed",
                    errorMessage: message,
                    scheduledFor: decision.scheduledFor,
                    periodClock,
                  }),
                  claimKey,
                },
                windowStart,
              });
          } catch (recordErr) {
            log.error(
              { err: recordErr, companyId: company.id, subscriptionId: plan.id },
              "Failed to persist scheduled report delivery failure"
            );
          }
        }
      }
    } catch (err) {
      companyResult.status = "error";
      companyResult.errors += 1;
      companyResult.message = errorMessage(err);
      log.error({ err, companyId: company.id }, "Failed to scan report delivery subscriptions");
    } finally {
      companyResult.finishedAt = new Date();
      addCompanyScanResult(result, companyResult);
      await recordCompanySchedulerScan(company.id, companyResult);
      if (companyResult.scannedSubscriptions > 0) {
        await automations.recordAutomationRun(
          "reportDeliveries",
          company.id,
          companyResult.status === "error" ? "failed" : "ok",
          { sent: companyResult.queuedRuns, scanned: companyResult.scannedSubscriptions },
          companyResult.status === "error" ? (companyResult.message ?? null) : null
        );
      }
    }
  }

  if (result.queuedRuns > 0 || result.errors > 0) {
    log.info(result, "Report delivery scheduler scan complete");
  }

  return result;
}
