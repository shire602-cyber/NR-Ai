import {
  reportAutomationStarters,
  reportAutomationTriggerRules,
  reportCatalog,
  reportDecisionShortcuts,
  reportDeliverySubscriptionHref,
  reportDeliverySubscriptions,
  reportPackTemplates,
  reportPersonas,
  reportSuiteHref,
  reportSuiteProfiles,
  type ReportDeliverySubscription,
  type ReportPersona,
  type ReportWorkflowGapFilter,
} from "../../client/src/lib/reportCatalog";
import arabicReportCatalog from "../../client/src/locales/ar-catalog/reportCatalog.json";
import { googleSheetsDeliveryAvailable } from "../integrations/googleSheetsGate";
import { EMAIL_NOT_SET_UP_MESSAGE } from "../../shared/notification-copy";
import { renderServerCopy } from "../../shared/server-copy";
import type {
  CompanyReportDeliveryRun,
  CompanyReportDeliverySubscription,
  InsertCompanyReportDeliveryRun,
  InsertNotification,
} from "../../shared/schema";

export type ReportDeliverySetting = Pick<
  CompanyReportDeliverySubscription,
  | "subscriptionId"
  | "enabled"
  | "cadenceOverride"
  | "channelOverride"
  | "formatOverride"
  | "recipientsOverride"
  | "deliveryGuardrailOverride"
  | "updatedAt"
>;

export interface ReportDeliveryPlan {
  id: string;
  persona: ReportPersona;
  title: string;
  audience: string;
  cadence: string;
  channel: string;
  format: string;
  recipients: string;
  deliveryGuardrail: string;
  enabled: boolean;
  settingsSource: "catalog" | "company";
  settingsUpdatedAt: string | null;
  href: string;
  nextRunAt: string;
  nextRunLabel: string;
  status: "ready" | "setup" | "paused";
  reportCount: number;
  readyReportCount: number;
  triggerRuleCount: number;
  suiteCount: number;
  packTemplate: {
    id: string;
    title: string;
  } | null;
  automationStarter: {
    id: string;
    title: string;
  } | null;
  decisionShortcut: {
    id: string;
    question: string;
  } | null;
  reports: Array<{
    id: string;
    name: string;
    status: string;
  }>;
  triggerRules: Array<{
    id: string;
    title: string;
    severity: string;
  }>;
  reportSuites: Array<{
    id: string;
    title: string;
    workflow: string;
    href: string;
  }>;
  preview: ReportDeliveryPreview;
}

export interface ReportDeliveryPreview {
  summary: string;
  readinessLabel: string;
  checklist: Array<{
    label: string;
    status: "ready" | "review" | "paused";
    detail: string;
  }>;
  reportNames: string[];
  triggerRuleTitles: string[];
  suiteTitles: string[];
}

export interface ReportDeliveryHandoffReview {
  gap: ReportWorkflowGapFilter;
  message: string;
  detail: string;
  latestRunId?: string | null;
}

export function isReportDeliveryPersona(value: unknown): value is ReportPersona {
  return typeof value === "string" && reportPersonas.includes(value as ReportPersona);
}

function addUtcDays(date: Date, days: number): Date {
  const next = new Date(date);
  next.setUTCDate(next.getUTCDate() + days);
  return next;
}

function atUtcHour(date: Date, hour: number): Date {
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), hour, 0, 0, 0)
  );
}

export type ReportDeliveryCadenceKind =
  | "weekly-monday"
  | "weekdays"
  | "daily"
  | "weekly"
  | "month-end"
  | "monthly"
  | "tax-deadline";

/**
 * The one place cadence wording becomes a schedule. Keyword order matters: the first
 * match wins. A cadence that names nothing recognisable is weekly.
 */
export function cadenceKind(cadence: string): ReportDeliveryCadenceKind {
  const normalized = cadence.toLowerCase();
  if (normalized.includes("weekday")) return "weekdays";
  if (normalized.includes("monday")) return "weekly-monday";
  if (normalized.includes("daily")) return "daily";
  if (normalized.includes("month-end")) return "month-end";
  if (normalized.includes("monthly")) return "monthly";
  if (normalized.includes("tax") || normalized.includes("deadline")) return "tax-deadline";
  return "weekly";
}

function isUtcMonthEnd(date: Date): boolean {
  return addUtcDays(date, 1).getUTCDate() === 1;
}

/** True when `date`'s UTC day is a delivery day for the cadence. */
function isCadenceDay(kind: ReportDeliveryCadenceKind, date: Date): boolean {
  const weekday = date.getUTCDay();
  switch (kind) {
    case "daily":
      return true;
    case "weekdays":
      return weekday >= 1 && weekday <= 5;
    case "weekly-monday":
    case "weekly":
      return weekday === 1;
    case "month-end":
      return isUtcMonthEnd(date);
    case "monthly":
      return date.getUTCDate() === 1;
    case "tax-deadline":
      return date.getUTCDate() === 15;
  }
}

function cadenceStartHour(kind: ReportDeliveryCadenceKind): number {
  return kind === "month-end" ? 17 : 8;
}

/** True while the cadence's delivery window is open (from its start hour to the end of the day). */
export function cadenceWindowIsDue(cadence: string, now: Date): boolean {
  const kind = cadenceKind(cadence);
  return isCadenceDay(kind, now) && now.getUTCHours() >= cadenceStartHour(kind);
}

export function estimateReportDeliveryNextRun(
  subscription: Pick<ReportDeliverySubscription, "cadence">,
  now = new Date()
): Date {
  const kind = cadenceKind(subscription.cadence);
  const hour = cadenceStartHour(kind);
  // The first window start strictly after `now`; the longest gap is 31 days (monthly).
  for (let offset = 0; offset <= 62; offset += 1) {
    const day = addUtcDays(now, offset);
    if (!isCadenceDay(kind, day)) continue;
    const start = atUtcHour(day, hour);
    if (start > now) return start;
  }
  return atUtcHour(addUtcDays(now, 7), 8);
}

/**
 * The latest delivery window start at or before `now` (same grid as
 * `estimateReportDeliveryNextRun`), or null when none opened within the last 62 days.
 * Looks back day by day, so the work is bounded however long a subscription was paused.
 */
export function latestReportDeliveryWindowStart(cadence: string, now: Date): Date | null {
  const kind = cadenceKind(cadence);
  const hour = cadenceStartHour(kind);
  for (let offset = 0; offset <= 62; offset += 1) {
    const day = addUtcDays(now, -offset);
    if (!isCadenceDay(kind, day)) continue;
    const start = atUtcHour(day, hour);
    if (start <= now) return start;
  }
  return null;
}

function formatNextRunLabel(nextRunAt: Date): string {
  return nextRunAt.toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

export const EMAIL_DELIVERY_CHANNEL = "Email with PDF and Excel attachments";
export const EMAIL_AND_SHEETS_DELIVERY_CHANNEL =
  "Email with PDF and Excel attachments, plus a Google Sheets copy";

/** True when text names Google Sheets as a delivery channel. */
export function mentionsGoogleSheets(value: string | null | undefined): boolean {
  return /google\s*sheets|\bsheets?\b/i.test(value ?? "");
}

/**
 * The channel label is derived from what the server can really do (R12-01): every
 * delivery emails a server-rendered PDF + XLSX; a Google Sheets copy is mentioned only
 * when the google_sheets capability is live and the subscription (or override) asks for it.
 */
export function resolveReportDeliveryChannel(
  subscription: Pick<ReportDeliverySubscription, "googleSheetsCopy">,
  override?: string | null,
  sheetsLive: boolean = googleSheetsDeliveryAvailable()
): string {
  const wantsSheets = override ? mentionsGoogleSheets(override) : !!subscription.googleSheetsCopy;
  return wantsSheets && sheetsLive ? EMAIL_AND_SHEETS_DELIVERY_CHANNEL : EMAIL_DELIVERY_CHANNEL;
}

export function buildReportDeliveryPlan(
  subscription: ReportDeliverySubscription,
  now = new Date(),
  setting?: ReportDeliverySetting | null
): ReportDeliveryPlan {
  const cadenceOverride = setting?.cadenceOverride;
  const cadenceKey = `reportCatalog.delivery.${subscription.id}.cadence`;
  const arabicCadence = (arabicReportCatalog as Record<string, string>)[cadenceKey];
  // Saved catalog labels represent the same schedule in either locale.
  const cadence =
    cadenceOverride && cadenceOverride !== arabicCadence ? cadenceOverride : subscription.cadence;
  const channel = resolveReportDeliveryChannel(subscription, setting?.channelOverride);
  const format = setting?.formatOverride || subscription.format;
  const recipients = setting?.recipientsOverride || subscription.recipients;
  const deliveryGuardrail = setting?.deliveryGuardrailOverride || subscription.deliveryGuardrail;
  const enabled = setting?.enabled ?? true;
  const reports = subscription.reportIds
    .map((reportId) => reportCatalog.find((report) => report.id === reportId))
    .filter((report): report is (typeof reportCatalog)[number] => Boolean(report));
  const readyReportCount = reports.filter((report) => report.status !== "planned").length;
  const triggerRules = subscription.triggerRuleIds
    .map((ruleId) => reportAutomationTriggerRules.find((rule) => rule.id === ruleId))
    .filter((rule): rule is (typeof reportAutomationTriggerRules)[number] => Boolean(rule));
  const packTemplate = reportPackTemplates.find(
    (template) => template.id === subscription.packTemplateId
  );
  const automationStarter = reportAutomationStarters.find(
    (starter) => starter.id === subscription.automationStarterId
  );
  const decisionShortcut = reportDecisionShortcuts.find(
    (shortcut) => shortcut.id === subscription.decisionShortcutId
  );
  const reportSuites = reportSuiteProfiles.filter(
    (suite) => suite.deliverySubscriptionId === subscription.id
  );
  const nextRunAt = estimateReportDeliveryNextRun({ cadence }, now);
  const blockedReportCount = reports.length - readyReportCount;
  const readinessLabel = !enabled
    ? "Paused"
    : blockedReportCount > 0
      ? "Setup needed before queue"
      : "Ready for queue";
  const preview: ReportDeliveryPreview = {
    summary: `${format} (PDF and Excel, rendered from posted ledger entries) to ${recipients}. ${channel}.`,
    readinessLabel,
    checklist: [
      {
        label: "Reports",
        status: blockedReportCount > 0 ? "review" : "ready",
        detail: `${readyReportCount}/${reports.length} reports ready for this pack.`,
      },
      {
        label: "Report suites",
        status: reportSuites.length > 0 ? "ready" : "review",
        detail:
          reportSuites.length > 0
            ? reportSuites.map((suite) => suite.title).join(", ")
            : "No role-based report suite is attached to this delivery.",
      },
      {
        label: "Guardrail",
        status: enabled ? "ready" : "paused",
        detail: deliveryGuardrail,
      },
      {
        label: "Recipients",
        status: enabled ? "ready" : "paused",
        detail: recipients,
      },
      {
        label: "Automation rules",
        status: triggerRules.length > 0 ? "review" : "ready",
        detail:
          triggerRules.length > 0
            ? `${triggerRules.length} trigger rules will be checked before delivery.`
            : "No trigger rules are attached to this subscription.",
      },
    ],
    reportNames: reports.map((report) => report.name),
    triggerRuleTitles: triggerRules.map((rule) => rule.title),
    suiteTitles: reportSuites.map((suite) => suite.title),
  };

  return {
    id: subscription.id,
    persona: subscription.persona,
    title: subscription.title,
    audience: subscription.audience,
    cadence,
    channel,
    format,
    recipients,
    deliveryGuardrail,
    enabled,
    settingsSource: setting ? "company" : "catalog",
    settingsUpdatedAt: setting?.updatedAt ? new Date(setting.updatedAt).toISOString() : null,
    href: reportDeliverySubscriptionHref(subscription),
    nextRunAt: nextRunAt.toISOString(),
    nextRunLabel: formatNextRunLabel(nextRunAt),
    status: !enabled ? "paused" : readyReportCount === reports.length ? "ready" : "setup",
    reportCount: reports.length,
    readyReportCount,
    triggerRuleCount: triggerRules.length,
    suiteCount: reportSuites.length,
    packTemplate: packTemplate ? { id: packTemplate.id, title: packTemplate.title } : null,
    automationStarter: automationStarter
      ? { id: automationStarter.id, title: automationStarter.title }
      : null,
    decisionShortcut: decisionShortcut
      ? { id: decisionShortcut.id, question: decisionShortcut.question }
      : null,
    reports: reports.map((report) => ({
      id: report.id,
      name: report.name,
      status: report.status,
    })),
    triggerRules: triggerRules.map((rule) => ({
      id: rule.id,
      title: rule.title,
      severity: rule.severity,
    })),
    reportSuites: reportSuites.map((suite) => ({
      id: suite.id,
      title: suite.title,
      workflow: suite.workflow,
      href: reportSuiteHref(suite),
    })),
    preview,
  };
}

export function getReportDeliveryPlans(
  options: {
    persona?: ReportPersona | null;
    now?: Date;
    settings?: ReportDeliverySetting[];
  } = {}
): ReportDeliveryPlan[] {
  const settingsBySubscriptionId = new Map(
    (options.settings ?? []).map((setting) => [setting.subscriptionId, setting])
  );

  return reportDeliverySubscriptions
    .filter((subscription) => !options.persona || subscription.persona === options.persona)
    .map((subscription) =>
      buildReportDeliveryPlan(
        subscription,
        options.now,
        settingsBySubscriptionId.get(subscription.id)
      )
    );
}

export function getReportDeliveryPlan(
  subscriptionId: string,
  now = new Date(),
  settings: ReportDeliverySetting[] = []
): ReportDeliveryPlan | null {
  const subscription = reportDeliverySubscriptions.find((item) => item.id === subscriptionId);
  const setting = settings.find((item) => item.subscriptionId === subscriptionId);
  return subscription ? buildReportDeliveryPlan(subscription, now, setting) : null;
}

export function buildReportDeliveryNotificationInput(input: {
  userId: string;
  companyId: string;
  subscriptionId: string;
  now?: Date;
  settings?: ReportDeliverySetting[];
  scheduledFor?: Date;
}): { notification: InsertNotification; plan: ReportDeliveryPlan } | null {
  const plan = getReportDeliveryPlan(input.subscriptionId, input.now, input.settings ?? []);
  if (!plan) return null;

  return {
    plan,
    notification: buildReportDeliveryNotificationForPlan({
      userId: input.userId,
      companyId: input.companyId,
      plan,
      scheduledFor: input.scheduledFor,
    }),
  };
}

export function buildReportDeliveryHandoffReview(input: {
  plan: ReportDeliveryPlan;
  latestRun?: Pick<
    CompanyReportDeliveryRun,
    | "id"
    | "status"
    | "readinessStatus"
    | "errorMessage"
    | "readyReportCount"
    | "reportCount"
    | "blockedReason"
  > | null;
}): ReportDeliveryHandoffReview | null {
  const { plan, latestRun } = input;
  // T-361: a run held back only because the sender's email is unverified is not a delivery gap.
  // Nothing needs acknowledging; the next window sends once the owner verifies.
  const awaitingVerification =
    latestRun?.status === "blocked" && latestRun.blockedReason === "email_unverified";
  if (
    !awaitingVerification &&
    (latestRun?.status === "failed" || latestRun?.status === "blocked")
  ) {
    return {
      gap: "delivery-gaps",
      message: renderServerCopy("reportDelivery.handoff.title"),
      detail:
        latestRun.errorMessage ??
        (latestRun.status === "blocked"
          ? renderServerCopy("reportDelivery.handoff.blocked")
          : renderServerCopy("reportDelivery.handoff.recover")),
      latestRunId: latestRun.id,
    };
  }

  const reportGapCount = Math.max(0, plan.reportCount - plan.readyReportCount);
  if (reportGapCount > 0 || plan.status === "setup") {
    return {
      gap: "report-gaps",
      message: renderServerCopy("reportDelivery.handoff.title"),
      detail: renderServerCopy("reportDelivery.handoff.reportsReady", {
        ready: plan.readyReportCount,
        total: plan.reportCount,
      }),
      latestRunId: latestRun?.id ?? null,
    };
  }

  if (latestRun && latestRun.readinessStatus !== "ready") {
    return {
      gap: "delivery-gaps",
      message: renderServerCopy("reportDelivery.handoff.title"),
      detail: renderServerCopy("reportDelivery.handoff.readiness", {
        status: latestRun.readinessStatus,
      }),
      latestRunId: latestRun.id,
    };
  }

  return null;
}

export function buildReportDeliveryNotificationForPlan(input: {
  userId: string;
  companyId: string;
  plan: ReportDeliveryPlan;
  scheduledFor?: Date;
  /** Outcome of the executed run; the notification never claims more than happened. */
  run?: Pick<
    CompanyReportDeliveryRun,
    "status" | "errorMessage" | "blockedReason" | "recipientAddresses"
  > | null;
}): InsertNotification {
  const { plan, run } = input;

  const scheduledFor = input.scheduledFor ?? new Date(plan.nextRunAt);
  const scheduledForLabel = formatNextRunLabel(scheduledFor);
  const suiteLabel = plan.reportSuites.length
    ? ` Suite: ${plan.reportSuites.map((suite) => suite.title).join(", ")}.`
    : "";
  const status = run?.status ?? "queued";
  const recipientCount = run?.recipientAddresses?.length ?? 0;
  const titleKey =
    (
      {
        sent: "notification.reportDeliverySent.title",
        blocked: "notification.reportDeliveryBlocked.title",
        failed: "notification.reportDeliveryFailed.title",
      } as Record<string, string>
    )[status] ?? "notification.reportDeliveryQueued.title";
  const title = renderServerCopy(titleKey, { title: plan.title });
  // D2b (CTO 11): a missing email provider is reported in user terms with a link to set it up;
  // provider and environment details are logged server-side only.
  const emailNotSetUp = status === "blocked" && run?.blockedReason === "no_email_provider";
  const outcome =
    status === "sent"
      ? renderServerCopy(
          recipientCount === 1
            ? "notification.reportDeliverySentOne.message"
            : "notification.reportDeliverySent.message",
          { count: recipientCount }
        )
      : status === "blocked" || status === "failed"
        ? `${renderServerCopy("notification.reportDeliveryNothingSent.message")} ${run?.errorMessage ?? ""}`.trim()
        : renderServerCopy("notification.reportDeliveryScheduled.message", {
            format: plan.format,
            date: scheduledForLabel,
          });

  return {
    userId: input.userId,
    companyId: input.companyId,
    type: "system",
    title,
    message: emailNotSetUp
      ? EMAIL_NOT_SET_UP_MESSAGE
      : `${outcome} ${plan.channel}.${suiteLabel} Guardrail: ${plan.deliveryGuardrail}`,
    priority:
      status === "sent" || (status === "queued" && plan.status === "ready") ? "normal" : "high",
    relatedEntityType: "report_delivery_subscription",
    actionUrl: plan.href,
    isRead: false,
    isDismissed: false,
    scheduledFor,
  };
}

/** Snapshot key holding the exact clock (ISO) the run's pack period is taken from. */
export const REPORT_DELIVERY_PERIOD_CLOCK_KEY = "periodClock";

/** The stored period clock of a run snapshot, or null when absent or malformed. */
export function readReportDeliveryPeriodClock(snapshot: unknown): Date | null {
  if (!snapshot || typeof snapshot !== "object") return null;
  const raw = (snapshot as Record<string, unknown>)[REPORT_DELIVERY_PERIOD_CLOCK_KEY];
  if (typeof raw !== "string") return null;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) || date.toISOString() !== raw ? null : date;
}

export function buildReportDeliveryRunInput(input: {
  companyId: string;
  queuedBy: string;
  plan: ReportDeliveryPlan;
  status?: "queued" | "rendering" | "failed" | "sent" | "blocked" | "cancelled";
  errorMessage?: string | null;
  notificationId?: string | null;
  retriedFromRunId?: string | null;
  scheduledFor?: Date;
  /** The clock the executor takes the pack period from, kept so a retry covers the same period. */
  periodClock?: Date | null;
}): InsertCompanyReportDeliveryRun {
  const { plan } = input;
  const scheduledFor = input.scheduledFor ?? new Date(plan.nextRunAt);
  const scheduledForLabel = formatNextRunLabel(scheduledFor);

  return {
    companyId: input.companyId,
    subscriptionId: plan.id,
    status: input.status ?? "queued",
    readinessStatus: plan.status,
    notificationId: input.notificationId ?? null,
    retriedFromRunId: input.retriedFromRunId ?? null,
    errorMessage: input.errorMessage ?? null,
    scheduledFor,
    queuedBy: input.queuedBy,
    channel: plan.channel,
    format: plan.format,
    recipients: plan.recipients,
    deliveryGuardrail: plan.deliveryGuardrail,
    reportCount: plan.reportCount,
    readyReportCount: plan.readyReportCount,
    triggerRuleCount: plan.triggerRuleCount,
    snapshot: {
      title: plan.title,
      persona: plan.persona,
      audience: plan.audience,
      href: plan.href,
      nextRunAt: scheduledFor.toISOString(),
      nextRunLabel: scheduledForLabel,
      errorMessage: input.errorMessage ?? null,
      retriedFromRunId: input.retriedFromRunId ?? null,
      ...(input.periodClock
        ? { [REPORT_DELIVERY_PERIOD_CLOCK_KEY]: input.periodClock.toISOString() }
        : {}),
      settingsSource: plan.settingsSource,
      reports: plan.reports,
      triggerRules: plan.triggerRules,
      reportSuites: plan.reportSuites,
      packTemplate: plan.packTemplate,
      automationStarter: plan.automationStarter,
      decisionShortcut: plan.decisionShortcut,
      preview: plan.preview,
    },
  };
}
