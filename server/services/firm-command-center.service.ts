/**
 * Phase 6: Firm-Wide Command Center
 *
 * Pure-logic service powering NRA management's bird's-eye view across 100+
 * client companies. The exported functions are split into two groups:
 *
 *   1. PURE LOGIC (no DB) — health scoring, alert generation, period
 *      comparison, ranking. These are unit-tested directly.
 *   2. DB-BACKED HELPERS — efficient SQL aggregations + cache I/O. These
 *      compose the pure functions on top of database results.
 *
 * Aggregations use SQL `GROUP BY` over `inArray(companyIds, ...)` to avoid
 * N+1 loops. Expensive results are memoized in `firm_metrics_cache` with a
 * caller-supplied TTL.
 */

import { db } from "../db";
import {
  and,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  lt,
  max,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import {
  addDays,
  addMonths,
  monthEnd,
  monthStart,
  uaeDayStart,
  uaeToday,
} from "../reporting/dates";
import { NON_RECEIVABLE_INVOICE_STATUSES } from "../reporting/settlement";
import {
  firmReceivablesAed,
  firmRevenueAed,
  sumReceivables,
  sumRevenue,
} from "./firm/receivables.service";
import {
  bankTransactions,
  companies,
  documentRequirements,
  firmAlerts,
  firmMetricsCache,
  invoices,
  receipts,
  vatReturns,
  type FirmAlert,
  type FirmAlertSeverity,
  type FirmAlertType,
} from "../../shared/schema";
import {
  accessibleClientsQuery,
  listAccessibleClientIds,
  resolveFirmContext,
  type FirmContext,
} from "./firm/scope";
import { assignStaff, staffWorkloadInput } from "./firm/staff.service";

import { isVatFilingRecorded } from "../../shared/vat-filing-status";
import { activeVatReturnFilter, vatFilingOutstandingFilter } from "../tax/vat-filing-filter";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface ClientHealthInputs {
  companyId: string;
  companyName: string;
  /** Number of expected onboarding documents still missing. */
  missingDocuments: number;
  /** Outstanding AED amount across overdue invoices; null when unknown (no rate to AED). */
  overdueBalance: number | null;
  /** Number of overdue invoices. */
  overdueInvoiceCount: number;
  /** Latest VAT return status, or null if none filed yet. */
  vatStatus: string | null;
  vatReference?: string | null;
  /** Due date of latest VAT return, or null. */
  vatDueDate: Date | null;
  /** Receipts uploaded but not yet posted to GL. */
  receiptBacklog: number;
  /** Most recent activity date (latest of any tracked event), or null. */
  lastActivityAt: Date | null;
  /** Whether onboarding wizard was completed. */
  onboardingCompleted: boolean;
  /** Reference "now" for deterministic scoring (defaults to current time). */
  now?: Date;
}

export interface ClientHealthScore {
  companyId: string;
  companyName: string;
  score: number; // 0..100, higher = healthier
  rating: "excellent" | "good" | "fair" | "poor" | "critical";
  factors: {
    missingDocuments: number;
    overdueBalance: number | null;
    overdueInvoiceCount: number;
    vatOnTime: boolean;
    vatOverdue: boolean;
    receiptBacklog: number;
    daysSinceActivity: number | null;
    onboardingCompleted: boolean;
  };
}

export interface FirmDashboardSummary {
  totalClients: number;
  activeClients: number;
  /** Paid revenue in AED; clients with no rate to AED are left out and counted below. */
  /** Revenue (GL, ex-VAT, net of credit notes) in AED; null when no client's figure is known. */
  totalRevenue: number | null;
  /** Clients left out of totalRevenue because their revenue has no rate to AED. */
  unknownRevenueCount: number;
  totalOutstandingAr: number;
  /** Clients left out of totalOutstandingAr because their A/R has no rate to AED. */
  unknownArCount: number;
  totalVatLiability: number;
  /** Number of saved, unfiled VAT returns behind totalVatLiability. */
  vatLiabilityReturnCount: number;
  receiptsProcessedThisMonth: number;
  invoicesIssuedThisMonth: number;
  criticalAlertCount: number;
  warningAlertCount: number;
  averageHealthScore: number;
}

export interface PeriodComparisonSide {
  start: Date;
  end: Date;
  revenue: number | null;
  revenueUnknownCount: number;
  receipts: number;
  invoices: number;
}

export interface PeriodComparison {
  current: PeriodComparisonSide;
  previous: PeriodComparisonSide;
  deltas: {
    revenuePct: number | null;
    receiptsPct: number;
    invoicesPct: number;
  };
}

export interface AlertCandidate {
  companyId: string | null;
  alertType: FirmAlertType;
  severity: FirmAlertSeverity;
  message: string;
  metadata?: Record<string, unknown>;
}

export interface ClientSnapshot {
  companyId: string;
  companyName: string;
  onboardingCompleted: boolean;
  vatStatus: ClientHealthInputs["vatStatus"];
  vatReference?: string | null;
  vatDueDate: Date | null;
  overdueBalance: number | null;
  overdueInvoiceCount: number;
  missingDocuments: number;
  receiptBacklog: number;
  lastActivityAt: Date | null;
}

// ─── Constants ────────────────────────────────────────────────────────────────

/** Health score thresholds. */
const HEALTH_RATINGS: Array<{ min: number; rating: ClientHealthScore["rating"] }> = [
  { min: 85, rating: "excellent" },
  { min: 70, rating: "good" },
  { min: 50, rating: "fair" },
  { min: 30, rating: "poor" },
  { min: 0, rating: "critical" },
];

/** Days a client may be inactive before triggering a stale_activity alert. */
export const STALE_ACTIVITY_DAYS = 30;
/** Overdue AR threshold (AED) for an overdue_balance alert. */
export const OVERDUE_BALANCE_THRESHOLD = 10_000;
/** Days before a VAT due date to start surfacing it as critical. */
export const VAT_DEADLINE_CRITICAL_DAYS = 7;
/** Days before a VAT due date to start surfacing it as warning. */
export const VAT_DEADLINE_WARNING_DAYS = 30;

// ─── Pure logic: health scoring ───────────────────────────────────────────────

/**
 * Compute a 0..100 health score for one client.
 *
 * Scoring is additive starting from 100 and subtracting penalties. We deliberately
 * keep this readable rather than weighted-multiplicative — the firm UI shows the
 * factor list alongside the score, so penalties must map 1:1 to displayed reasons.
 */
export function calculateHealthScore(inputs: ClientHealthInputs): ClientHealthScore {
  const now = inputs.now ?? new Date();
  let score = 100;

  // Missing documents: each missing doc costs up to 5 points (cap at 20).
  const docPenalty = Math.min(inputs.missingDocuments * 5, 20);
  score -= docPenalty;

  // Overdue balance: tiered. >100k = -25, >50k = -15, >10k = -8, >0 = -3.
  let balancePenalty = 0;
  // An unknown balance (no rate to AED) is not clean: with overdue invoices it takes the 8-point
  // tier, the same tier as the ">= 10k" overdue_balance alert it raises.
  const overdueBalance = inputs.overdueBalance;
  if (overdueBalance === null) balancePenalty = inputs.overdueInvoiceCount > 0 ? 8 : 0;
  else if (overdueBalance > 100_000) balancePenalty = 25;
  else if (overdueBalance > 50_000) balancePenalty = 15;
  else if (overdueBalance > 10_000) balancePenalty = 8;
  else if (overdueBalance > 0) balancePenalty = 3;
  score -= balancePenalty;

  // An open filing has a penalty when it is overdue or due within 14 days.
  let vatOnTime = true;
  let vatOverdue = false;
  if (inputs.vatStatus === null) {
    score -= 5;
    vatOnTime = false;
  } else if (!isVatFilingRecorded(inputs.vatStatus, inputs.vatReference)) {
    if (inputs.vatDueDate) {
      const msUntilDue = inputs.vatDueDate.getTime() - now.getTime();
      const daysUntilDue = Math.floor(msUntilDue / (1000 * 60 * 60 * 24));
      if (msUntilDue < 0) {
        score -= 20;
        vatOnTime = false;
        vatOverdue = true;
      } else if (daysUntilDue <= 14) {
        score -= 10;
        vatOnTime = false;
      }
    }
  }

  // Receipt backlog: each pending receipt costs 0.5pt (cap at 15).
  const backlogPenalty = Math.min(inputs.receiptBacklog * 0.5, 15);
  score -= backlogPenalty;

  // Days since activity: 30+ days = -10, 60+ = -20, 90+ = -30. Null = -10.
  let daysSinceActivity: number | null = null;
  if (inputs.lastActivityAt === null) {
    score -= 10;
  } else {
    daysSinceActivity = Math.floor(
      (now.getTime() - inputs.lastActivityAt.getTime()) / (1000 * 60 * 60 * 24)
    );
    if (daysSinceActivity >= 90) score -= 30;
    else if (daysSinceActivity >= 60) score -= 20;
    else if (daysSinceActivity >= 30) score -= 10;
  }

  // Onboarding incomplete: -5
  if (!inputs.onboardingCompleted) score -= 5;

  // Clamp.
  score = Math.max(0, Math.min(100, Math.round(score)));

  const rating = HEALTH_RATINGS.find((r) => score >= r.min)?.rating ?? "critical";

  return {
    companyId: inputs.companyId,
    companyName: inputs.companyName,
    score,
    rating,
    factors: {
      missingDocuments: inputs.missingDocuments,
      overdueBalance: inputs.overdueBalance,
      overdueInvoiceCount: inputs.overdueInvoiceCount,
      vatOnTime,
      vatOverdue,
      receiptBacklog: inputs.receiptBacklog,
      daysSinceActivity,
      onboardingCompleted: inputs.onboardingCompleted,
    },
  };
}

// ─── Pure logic: alert generation ─────────────────────────────────────────────

/**
 * Generate alert candidates for a single client snapshot. The caller decides
 * whether to persist them — typically by deduplicating against existing rows
 * in firm_alerts.
 */
export function generateAlertsForClient(
  snapshot: ClientSnapshot,
  now: Date = new Date()
): AlertCandidate[] {
  const alerts: AlertCandidate[] = [];

  // 1. VAT deadline approaching / overdue
  if (
    snapshot.vatDueDate &&
    !isVatFilingRecorded(snapshot.vatStatus ?? "", snapshot.vatReference)
  ) {
    const msUntilDue = snapshot.vatDueDate.getTime() - now.getTime();
    const daysUntilDue = Math.floor(msUntilDue / (1000 * 60 * 60 * 24));
    if (msUntilDue < 0) {
      alerts.push({
        companyId: snapshot.companyId,
        alertType: "vat_deadline",
        severity: "critical",
        message: `${snapshot.companyName}: VAT return ${Math.abs(daysUntilDue)} days overdue`,
        metadata: {
          dueDate: snapshot.vatDueDate.toISOString(),
          daysOverdue: Math.abs(daysUntilDue),
        },
      });
    } else if (daysUntilDue <= VAT_DEADLINE_CRITICAL_DAYS) {
      alerts.push({
        companyId: snapshot.companyId,
        alertType: "vat_deadline",
        severity: "critical",
        message: `${snapshot.companyName}: VAT return due in ${daysUntilDue} days`,
        metadata: { dueDate: snapshot.vatDueDate.toISOString(), daysUntilDue },
      });
    } else if (daysUntilDue <= VAT_DEADLINE_WARNING_DAYS) {
      alerts.push({
        companyId: snapshot.companyId,
        alertType: "vat_deadline",
        severity: "warning",
        message: `${snapshot.companyName}: VAT return due in ${daysUntilDue} days`,
        metadata: { dueDate: snapshot.vatDueDate.toISOString(), daysUntilDue },
      });
    }
  }

  // 2. Stale activity
  if (snapshot.lastActivityAt) {
    const daysSince = Math.floor(
      (now.getTime() - snapshot.lastActivityAt.getTime()) / (1000 * 60 * 60 * 24)
    );
    if (daysSince >= STALE_ACTIVITY_DAYS) {
      alerts.push({
        companyId: snapshot.companyId,
        alertType: "stale_activity",
        severity: daysSince >= 90 ? "critical" : "warning",
        message: `${snapshot.companyName}: no activity for ${daysSince} days`,
        metadata: { daysSinceActivity: daysSince },
      });
    }
  } else {
    alerts.push({
      companyId: snapshot.companyId,
      alertType: "stale_activity",
      severity: "warning",
      message: `${snapshot.companyName}: no activity recorded yet`,
    });
  }

  // 3. High overdue balance
  if (snapshot.overdueBalance === null && snapshot.overdueInvoiceCount > 0) {
    // No rate to AED: the amount is unknown, so say so and use the count only.
    alerts.push({
      companyId: snapshot.companyId,
      alertType: "overdue_balance",
      severity: "warning",
      message: `${snapshot.companyName}: ${snapshot.overdueInvoiceCount} overdue invoices (amount unknown, no exchange rate to AED)`,
      metadata: {
        overdueBalance: null,
        overdueInvoiceCount: snapshot.overdueInvoiceCount,
      },
    });
  } else if (
    snapshot.overdueBalance !== null &&
    snapshot.overdueBalance >= OVERDUE_BALANCE_THRESHOLD
  ) {
    const severity: FirmAlertSeverity = snapshot.overdueBalance >= 100_000 ? "critical" : "warning";
    alerts.push({
      companyId: snapshot.companyId,
      alertType: "overdue_balance",
      severity,
      message: `${snapshot.companyName}: AED ${snapshot.overdueBalance.toLocaleString("en-AE")} overdue across ${snapshot.overdueInvoiceCount} invoices`,
      metadata: {
        overdueBalance: snapshot.overdueBalance,
        overdueInvoiceCount: snapshot.overdueInvoiceCount,
      },
    });
  }

  // 4. Incomplete onboarding
  if (!snapshot.onboardingCompleted) {
    alerts.push({
      companyId: snapshot.companyId,
      alertType: "incomplete_onboarding",
      severity: "info",
      message: `${snapshot.companyName}: onboarding not yet completed`,
    });
  }

  // 5. Missing documents
  if (snapshot.missingDocuments > 0) {
    alerts.push({
      companyId: snapshot.companyId,
      alertType: "document_missing",
      severity: snapshot.missingDocuments >= 5 ? "warning" : "info",
      message: `${snapshot.companyName}: ${snapshot.missingDocuments} document(s) missing`,
      metadata: { missingCount: snapshot.missingDocuments },
    });
  }

  return alerts;
}

// ─── Pure logic: ranking ──────────────────────────────────────────────────────

export type ClientRankBy = "health" | "revenue" | "overdue" | "compliance";
export type SortDir = "asc" | "desc";

export interface RankableClient {
  companyId: string;
  companyName: string;
  healthScore: number;
  /** Paid revenue in AED; null when unknown (no rate to AED). */
  revenue: number | null;
  overdueBalance: number | null;
  /** Lower compliance number = worse compliance (matches health.factors). */
  complianceScore: number;
}

export function rankClients<T extends RankableClient>(
  clients: T[],
  by: ClientRankBy,
  dir: SortDir = "desc"
): T[] {
  const keyFn: Record<ClientRankBy, (c: T) => number | null> = {
    health: (c) => c.healthScore,
    revenue: (c) => c.revenue,
    overdue: (c) => c.overdueBalance,
    compliance: (c) => c.complianceScore,
  };
  const fn = keyFn[by];
  const factor = dir === "asc" ? 1 : -1;
  return [...clients].sort((a, b) => {
    const av = fn(a);
    const bv = fn(b);
    // Unknown figures sort last in both directions.
    if (av === null || bv === null) return av === bv ? 0 : av === null ? 1 : -1;
    return factor * (av - bv);
  });
}

// ─── Pure logic: period comparison ────────────────────────────────────────────

export interface PeriodMetric {
  /** GL revenue in AED; null when no client's figure is known (never 0 for unknown). */
  revenue: number | null;
  /** Clients left out of `revenue` because their revenue has no rate to AED (absent = 0). */
  revenueUnknownCount?: number;
  receipts: number;
  invoices: number;
}

export function calculatePeriodComparison(
  currentRange: { start: Date; end: Date },
  current: PeriodMetric,
  previousRange: { start: Date; end: Date },
  previous: PeriodMetric
): PeriodComparison {
  const pct = (curr: number, prev: number): number => {
    if (prev === 0) return curr === 0 ? 0 : 100;
    return Math.round(((curr - prev) / prev) * 1000) / 10; // one decimal
  };

  return {
    current: {
      start: currentRange.start,
      end: currentRange.end,
      revenue: current.revenue,
      revenueUnknownCount: current.revenueUnknownCount ?? 0,
      receipts: current.receipts,
      invoices: current.invoices,
    },
    previous: {
      start: previousRange.start,
      end: previousRange.end,
      revenue: previous.revenue,
      revenueUnknownCount: previous.revenueUnknownCount ?? 0,
      receipts: previous.receipts,
      invoices: previous.invoices,
    },
    deltas: {
      // Unknown on either side: no percentage (never a divide by zero or a made-up 0).
      revenuePct:
        current.revenue === null || previous.revenue === null
          ? null
          : pct(current.revenue, previous.revenue),
      receiptsPct: pct(current.receipts, previous.receipts),
      invoicesPct: pct(current.invoices, previous.invoices),
    },
  };
}

/**
 * The current UAE calendar month or quarter as UAE-midnight instants (`end` exclusive). Built from
 * the UAE date, never server-local time, so a UTC server agrees with the GL on month boundaries.
 */
export function currentPeriodRange(
  granularity: "month" | "quarter",
  now: Date = new Date()
): { start: Date; end: Date } {
  const today = uaeToday(now);
  const firstMonth =
    granularity === "month"
      ? monthStart(today)
      : `${today.slice(0, 4)}-${String(Math.floor((Number(today.slice(5, 7)) - 1) / 3) * 3 + 1).padStart(2, "0")}-01`;
  const lastDay = monthEnd(addMonths(firstMonth, granularity === "month" ? 0 : 2));
  return { start: uaeDayStart(firstMonth), end: uaeDayStart(addDays(lastDay, 1)) };
}

/**
 * The period immediately before `currentRange`, by calendar months: the previous calendar month for
 * a month, the previous quarter for a quarter (not an equal number of days, which drifts off the
 * month boundary).
 */
export function previousPeriodRange(currentRange: { start: Date; end: Date }): {
  start: Date;
  end: Date;
} {
  const startIso = uaeToday(currentRange.start);
  const endIso = uaeToday(currentRange.end);
  const months =
    (Number(endIso.slice(0, 4)) - Number(startIso.slice(0, 4))) * 12 +
    (Number(endIso.slice(5, 7)) - Number(startIso.slice(5, 7)));
  if (!Number.isInteger(months) || months < 1) {
    throw new Error(
      `previousPeriodRange needs a range of at least one calendar month (got ${months}: ${startIso} to ${endIso})`
    );
  }
  return {
    start: uaeDayStart(addMonths(startIso, -months)),
    end: new Date(currentRange.start.getTime()),
  };
}

// ─── Pure logic: workload distribution ────────────────────────────────────────

export interface StaffWorkloadInput {
  userId: string;
  userName: string;
  userEmail: string;
  assignments: Array<{ companyId: string; role: string }>;
}

export interface StaffWorkloadRow {
  userId: string;
  userName: string;
  userEmail: string;
  clientCount: number;
  rolesByName: Record<string, number>;
}

export function computeStaffWorkload(input: StaffWorkloadInput[]): StaffWorkloadRow[] {
  return input.map((s) => {
    const rolesByName: Record<string, number> = {};
    for (const a of s.assignments) {
      rolesByName[a.role] = (rolesByName[a.role] ?? 0) + 1;
    }
    return {
      userId: s.userId,
      userName: s.userName,
      userEmail: s.userEmail,
      clientCount: s.assignments.length,
      rolesByName,
    };
  });
}

// ─── Pure logic: batch scoping ────────────────────────────────────────────────

export interface BatchScopingResult {
  allowedCompanyIds: string[];
  rejectedCompanyIds: string[];
}

/**
 * Reduce a caller-supplied list of companyIds down to the ones the firm staff
 * member actually has access to. Returns both the allowed and rejected sets so
 * the caller can return per-company status to the UI.
 */
export function scopeBatchToAccessible(
  requested: string[],
  accessible: string[] | null
): BatchScopingResult {
  const dedupedRequested = Array.from(new Set(requested));
  if (accessible === null) {
    return { allowedCompanyIds: dedupedRequested, rejectedCompanyIds: [] };
  }
  const accessibleSet = new Set(accessible);
  const allowed: string[] = [];
  const rejected: string[] = [];
  for (const id of dedupedRequested) {
    if (accessibleSet.has(id)) allowed.push(id);
    else rejected.push(id);
  }
  return { allowedCompanyIds: allowed, rejectedCompanyIds: rejected };
}

// ─── DB-backed: client snapshots ──────────────────────────────────────────────

/**
 * Build snapshot rows for a list of company IDs in a single SQL pass per metric
 * type. No N+1 — all aggregations use GROUP BY + inArray.
 */
export async function buildClientSnapshots(
  companyIds: string[],
  _now: Date = new Date()
): Promise<ClientSnapshot[]> {
  if (companyIds.length === 0) return [];

  const companyRows = await db
    .select({
      id: companies.id,
      name: companies.name,
      onboardingCompleted: companies.onboardingCompleted,
    })
    .from(companies)
    .where(inArray(companies.id, companyIds));

  // Overdue invoices per company: settlement rule, AED (partial payments, credit notes, FX).
  const receivables = await firmReceivablesAed(companyIds);

  // Latest VAT return per company.
  const latestVatSub = db
    .select({
      companyId: vatReturns.companyId,
      maxPeriodEnd: max(vatReturns.periodEnd).as("max_period_end"),
    })
    .from(vatReturns)
    .where(and(inArray(vatReturns.companyId, companyIds), activeVatReturnFilter))
    .groupBy(vatReturns.companyId)
    .as("latest_vat_phase6");

  type VatRow = {
    companyId: string;
    status: string;
    ftaReferenceNumber: string | null;
    dueDate: Date;
  };
  const vatRows = (await db
    .select({
      companyId: vatReturns.companyId,
      status: vatReturns.status,
      ftaReferenceNumber: vatReturns.ftaReferenceNumber,
      dueDate: vatReturns.dueDate,
    })
    .from(vatReturns)
    .innerJoin(
      latestVatSub,
      and(
        eq(vatReturns.companyId, latestVatSub.companyId),
        eq(vatReturns.periodEnd, latestVatSub.maxPeriodEnd),
        activeVatReturnFilter
      )
    )) as VatRow[];
  const vatMap = new Map(vatRows.map((r) => [r.companyId, r]));

  // Unposted receipt backlog.
  type BacklogRow = { companyId: string; cnt: number };
  const backlogRows = (await db
    .select({ companyId: receipts.companyId, cnt: count() })
    .from(receipts)
    .where(and(inArray(receipts.companyId, companyIds), eq(receipts.posted, false)))
    .groupBy(receipts.companyId)) as BacklogRow[];
  const backlogMap = new Map(backlogRows.map((r) => [r.companyId, r.cnt]));

  // Missing documents: open document_requirements per company (same predicate as
  // detectMissingDocuments: not received, not waived, no receivedAt). One grouped query; a
  // company with no requirements configured has no row, so it counts 0.
  type MissingDocRow = { companyId: string; cnt: number };
  const missingDocRows = (await db
    .select({ companyId: documentRequirements.companyId, cnt: count() })
    .from(documentRequirements)
    .where(
      and(
        inArray(documentRequirements.companyId, companyIds),
        notInArray(documentRequirements.status, ["received", "waived"]),
        isNull(documentRequirements.receivedAt)
      )
    )
    .groupBy(documentRequirements.companyId)) as MissingDocRow[];
  const missingDocsMap = new Map(missingDocRows.map((r) => [r.companyId, Number(r.cnt)]));

  // Last activity = max(last invoice, last receipt, last bank tx) per company.
  type ActivityRow = { companyId: string; lastDate: Date | null };
  const [lastInvoice, lastReceipt, lastBank] = await Promise.all([
    db
      .select({ companyId: invoices.companyId, lastDate: max(invoices.createdAt) })
      .from(invoices)
      .where(inArray(invoices.companyId, companyIds))
      .groupBy(invoices.companyId) as Promise<ActivityRow[]>,
    db
      .select({ companyId: receipts.companyId, lastDate: max(receipts.createdAt) })
      .from(receipts)
      .where(inArray(receipts.companyId, companyIds))
      .groupBy(receipts.companyId) as Promise<ActivityRow[]>,
    db
      .select({
        companyId: bankTransactions.companyId,
        lastDate: max(bankTransactions.transactionDate),
      })
      .from(bankTransactions)
      .where(inArray(bankTransactions.companyId, companyIds))
      .groupBy(bankTransactions.companyId) as Promise<ActivityRow[]>,
  ]);
  const activityMap = new Map<string, Date | null>();
  for (const set of [lastInvoice, lastReceipt, lastBank]) {
    for (const r of set) {
      const existing = activityMap.get(r.companyId);
      if (!existing || (r.lastDate && r.lastDate > existing)) {
        activityMap.set(r.companyId, r.lastDate);
      }
    }
  }

  return companyRows.map((c: { id: string; name: string; onboardingCompleted: boolean }) => {
    const overdue = receivables.get(c.id);
    const vat = vatMap.get(c.id);
    return {
      companyId: c.id,
      companyName: c.name,
      onboardingCompleted: c.onboardingCompleted,
      vatStatus: (vat?.status as ClientSnapshot["vatStatus"]) ?? null,
      vatReference: vat?.ftaReferenceNumber,
      vatDueDate: vat?.dueDate ?? null,
      overdueBalance: overdue ? overdue.overdue : 0,
      overdueInvoiceCount: overdue?.overdueCount ?? 0,
      missingDocuments: missingDocsMap.get(c.id) ?? 0,
      receiptBacklog: backlogMap.get(c.id) ?? 0,
      lastActivityAt: activityMap.get(c.id) ?? null,
    };
  });
}

// ─── DB-backed: dashboard summary ─────────────────────────────────────────────

export async function buildDashboardSummary(
  companyIds: string[],
  now: Date = new Date()
): Promise<FirmDashboardSummary> {
  if (companyIds.length === 0) {
    return {
      totalClients: 0,
      activeClients: 0,
      totalRevenue: 0,
      unknownRevenueCount: 0,
      totalOutstandingAr: 0,
      unknownArCount: 0,
      totalVatLiability: 0,
      vatLiabilityReturnCount: 0,
      receiptsProcessedThisMonth: 0,
      invoicesIssuedThisMonth: 0,
      criticalAlertCount: 0,
      warningAlertCount: 0,
      averageHealthScore: 0,
    };
  }

  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  // One invalid-currency warning per company across the revenue and A/R figures of this request.
  const warnedCurrency = new Set<string>();

  const [companyRows, revenueRow, arRow, vatRow, monthReceipts, monthInvoices] = await Promise.all([
    db
      .select({ id: companies.id, isActive: companies.isActive })
      .from(companies)
      .where(inArray(companies.id, companyIds)),
    firmRevenueAed(companyIds, {}, warnedCurrency),
    firmReceivablesAed(companyIds, warnedCurrency),
    db
      // Payable only: a refund (negative box 14) is never netted into the liability total.
      .select({
        liability: sql<string>`COALESCE(SUM(GREATEST(${vatReturns.box14PayableTax}, 0)), 0)`,
        returnCount: count(),
      })
      .from(vatReturns)
      .where(and(inArray(vatReturns.companyId, companyIds), vatFilingOutstandingFilter)),
    db
      .select({ cnt: count() })
      .from(receipts)
      .where(and(inArray(receipts.companyId, companyIds), gte(receipts.createdAt, monthStart))),
    db
      .select({ cnt: count() })
      .from(invoices)
      .where(
        and(
          inArray(invoices.companyId, companyIds),
          notInArray(invoices.status, [...NON_RECEIVABLE_INVOICE_STATUSES]),
          sql`coalesce(${invoices.invoiceType}, 'invoice') <> 'credit_note'`,
          gte(invoices.date, monthStart)
        )
      ),
  ]);

  const arTotal = sumReceivables(arRow);
  const revenueTotal = sumRevenue(revenueRow);
  return {
    totalClients: companyRows.length,
    activeClients: companyRows.filter((c: { isActive: boolean }) => c.isActive).length,
    totalRevenue: revenueTotal.total,
    unknownRevenueCount: revenueTotal.unknownCount,
    totalOutstandingAr: arTotal.open,
    unknownArCount: arTotal.unknownOpenCount,
    totalVatLiability: Number(vatRow[0]?.liability ?? 0),
    vatLiabilityReturnCount: Number(vatRow[0]?.returnCount ?? 0),
    receiptsProcessedThisMonth: Number(monthReceipts[0]?.cnt ?? 0),
    invoicesIssuedThisMonth: Number(monthInvoices[0]?.cnt ?? 0),
    // Filled in by buildHealthScores() composer downstream.
    criticalAlertCount: 0,
    warningAlertCount: 0,
    averageHealthScore: 0,
  };
}

// ─── DB-backed: period comparison ─────────────────────────────────────────────

export async function fetchPeriodMetric(
  companyIds: string[],
  range: { start: Date; end: Date }
): Promise<PeriodMetric> {
  if (companyIds.length === 0) {
    return { revenue: 0, revenueUnknownCount: 0, receipts: 0, invoices: 0 };
  }

  // Revenue is the same GL figure as the client table (journal date, ex-VAT, AED per client).
  // `range.end` is exclusive, so the inclusive last day is the day before it.
  const [revenue, recCount, invCount] = await Promise.all([
    firmRevenueAed(companyIds, {
      from: uaeToday(range.start),
      to: addDays(uaeToday(range.end), -1),
    }).then(sumRevenue),
    db
      .select({ cnt: count() })
      .from(receipts)
      .where(
        and(
          inArray(receipts.companyId, companyIds),
          gte(receipts.createdAt, range.start),
          lt(receipts.createdAt, range.end)
        )
      ),
    db
      .select({ cnt: count() })
      .from(invoices)
      .where(
        and(
          inArray(invoices.companyId, companyIds),
          notInArray(invoices.status, [...NON_RECEIVABLE_INVOICE_STATUSES]),
          sql`coalesce(${invoices.invoiceType}, 'invoice') <> 'credit_note'`,
          gte(invoices.date, range.start),
          lt(invoices.date, range.end)
        )
      ),
  ]);

  return {
    revenue: revenue.total,
    revenueUnknownCount: revenue.unknownCount,
    receipts: Number(recCount[0]?.cnt ?? 0),
    invoices: Number(invCount[0]?.cnt ?? 0),
  };
}

// ─── DB-backed: alerts ────────────────────────────────────────────────────────

// Alert rows are keyed by user ID. Client-specific rows also require current firm access.
function firmAlertScope(ctx: FirmContext) {
  return and(
    eq(firmAlerts.firmId, ctx.userId),
    or(isNull(firmAlerts.companyId), inArray(firmAlerts.companyId, accessibleClientsQuery(ctx)))
  );
}

export async function listFirmAlerts(
  ctx: FirmContext,
  filters: { severity?: FirmAlertSeverity; isRead?: boolean } = {}
): Promise<FirmAlert[]> {
  const conds = [firmAlertScope(ctx)];
  if (filters.severity) conds.push(eq(firmAlerts.severity, filters.severity));
  if (filters.isRead !== undefined) conds.push(eq(firmAlerts.isRead, filters.isRead));

  return db
    .select()
    .from(firmAlerts)
    .where(and(...conds))
    .orderBy(desc(firmAlerts.createdAt));
}

export async function persistAlertCandidates(
  firmId: string,
  candidates: AlertCandidate[]
): Promise<FirmAlert[]> {
  if (candidates.length === 0) return [];

  const rows = candidates.map((c) => ({
    firmId,
    companyId: c.companyId,
    alertType: c.alertType,
    severity: c.severity,
    message: c.message,
    metadata: c.metadata ? JSON.stringify(c.metadata) : null,
  }));

  return db.insert(firmAlerts).values(rows).returning();
}

/**
 * Atomically generate alert candidates and persist only the ones that don't
 * already have an unresolved row for the same (companyId, alertType).
 *
 * Uses a transaction-scoped advisory lock keyed on the firm id so concurrent
 * /alerts/refresh calls from the same firm serialize on the dedupe step. This
 * prevents the read-then-insert race that would otherwise let two callers each
 * pass the dedupe filter and create duplicate alerts.
 */
export async function refreshFirmAlerts(
  firmId: string,
  candidates: AlertCandidate[]
): Promise<{ generated: number; created: FirmAlert[] }> {
  if (candidates.length === 0) return { generated: 0, created: [] };

  return await db.transaction(async (tx: typeof db) => {
    // Hash the firm id into two int4 keys to fit pg_advisory_xact_lock(int, int).
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${"firm_alerts_refresh"}), hashtext(${firmId}))`
    );

    type ExistingAlert = {
      id: string;
      companyId: string | null;
      alertType: string;
      severity: string;
      message: string;
      metadata: string | null;
    };
    const existing: ExistingAlert[] = await tx
      .select({
        id: firmAlerts.id,
        companyId: firmAlerts.companyId,
        alertType: firmAlerts.alertType,
        severity: firmAlerts.severity,
        message: firmAlerts.message,
        metadata: firmAlerts.metadata,
      })
      .from(firmAlerts)
      .where(and(eq(firmAlerts.firmId, firmId), sql`${firmAlerts.resolvedAt} IS NULL`));

    const keyOf = (companyId: string | null, alertType: string) =>
      `${companyId ?? ""}|${alertType}`;
    const existingByKey = new Map(existing.map((a) => [keyOf(a.companyId, a.alertType), a]));
    // Refresh message, severity and metadata of an unresolved row in place (same id,
    // is_read kept); resolved rows are never reopened.
    const fresh: AlertCandidate[] = [];
    for (const c of candidates) {
      const row = existingByKey.get(keyOf(c.companyId, c.alertType));
      if (!row) {
        fresh.push(c);
        continue;
      }
      const metadata = c.metadata ? JSON.stringify(c.metadata) : null;
      if (row.message !== c.message || row.severity !== c.severity || row.metadata !== metadata) {
        await tx
          .update(firmAlerts)
          .set({ message: c.message, severity: c.severity, metadata })
          .where(
            and(
              eq(firmAlerts.id, row.id),
              eq(firmAlerts.firmId, firmId),
              sql`${firmAlerts.resolvedAt} IS NULL`
            )
          );
      }
    }
    if (fresh.length === 0) return { generated: candidates.length, created: [] };

    const rows = fresh.map((c) => ({
      firmId,
      companyId: c.companyId,
      alertType: c.alertType,
      severity: c.severity,
      message: c.message,
      metadata: c.metadata ? JSON.stringify(c.metadata) : null,
    }));

    const created = await tx.insert(firmAlerts).values(rows).returning();
    return { generated: candidates.length, created };
  });
}

export async function findFirmAlertCompany(ctx: FirmContext, alertId: string) {
  const [alert] = await db
    .select({ companyId: firmAlerts.companyId })
    .from(firmAlerts)
    .where(and(eq(firmAlerts.id, alertId), firmAlertScope(ctx)));
  return alert ?? null;
}

export async function markAlertRead(ctx: FirmContext, alertId: string): Promise<FirmAlert | null> {
  const [updated] = await db
    .update(firmAlerts)
    .set({ isRead: true })
    .where(and(eq(firmAlerts.id, alertId), firmAlertScope(ctx)))
    .returning();
  return updated ?? null;
}

export async function resolveAlert(ctx: FirmContext, alertId: string): Promise<FirmAlert | null> {
  const [updated] = await db
    .update(firmAlerts)
    .set({ isRead: true, resolvedAt: new Date() })
    .where(and(eq(firmAlerts.id, alertId), firmAlertScope(ctx)))
    .returning();
  return updated ?? null;
}

// ─── DB-backed: staff workload ────────────────────────────────────────────────

/**
 * Staff workload (R15-03): the same staff definition as GET /firm/staff
 * (users with a firm role in the caller's firm), counted over that firm's
 * clients only.
 */
export async function fetchStaffWorkload(ctx: FirmContext): Promise<StaffWorkloadRow[]> {
  return computeStaffWorkload(await staffWorkloadInput(ctx));
}

/**
 * @deprecated Delegates to the one assignment service (server/services/firm/staff.service.ts).
 */
export async function assignStaffToCompany(
  ctx: FirmContext,
  userId: string,
  companyId: string,
  role: string = "accountant"
): Promise<void> {
  await assignStaff(ctx, { staffUserId: userId, companyId, role, action: "assign" });
}

// ─── DB-backed: cache ─────────────────────────────────────────────────────────

const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

function cachePeriodConditions(period?: { start: Date | null; end: Date | null }) {
  const start = period?.start ?? null;
  const end = period?.end ?? null;
  return [
    start ? eq(firmMetricsCache.periodStart, start) : isNull(firmMetricsCache.periodStart),
    end ? eq(firmMetricsCache.periodEnd, end) : isNull(firmMetricsCache.periodEnd),
  ];
}

export async function readMetricsCache<T>(
  firmId: string,
  metricType: string,
  ttlMs: number = DEFAULT_CACHE_TTL_MS,
  period?: { start: Date | null; end: Date | null }
): Promise<T | null> {
  const conds = [
    eq(firmMetricsCache.firmId, firmId),
    eq(firmMetricsCache.metricType, metricType),
    ...cachePeriodConditions(period),
  ];
  const [row] = await db
    .select()
    .from(firmMetricsCache)
    .where(and(...conds))
    .orderBy(desc(firmMetricsCache.calculatedAt))
    .limit(1);
  if (!row) return null;
  if (Date.now() - row.calculatedAt.getTime() > ttlMs) return null;
  try {
    return JSON.parse(row.metricValue) as T;
  } catch {
    return null;
  }
}

export async function writeMetricsCache<T>(
  firmId: string,
  metricType: string,
  value: T,
  period?: { start: Date | null; end: Date | null }
): Promise<void> {
  const periodStart = period?.start ?? null;
  const periodEnd = period?.end ?? null;

  await db.transaction(async (tx: typeof db) => {
    await tx
      .delete(firmMetricsCache)
      .where(
        and(
          eq(firmMetricsCache.firmId, firmId),
          eq(firmMetricsCache.metricType, metricType),
          ...cachePeriodConditions(period)
        )
      );

    await tx.insert(firmMetricsCache).values({
      firmId,
      metricType,
      metricValue: JSON.stringify(value),
      periodStart,
      periodEnd,
    });
  });
}

// ─── Helpers re-exported from rbac ────────────────────────────────────────────

/**
 * Resolve the companyIds the firm staff member can access, scoped to the
 * caller's firm (R15-12): firm_owner gets every client of the firm; other
 * firm roles only assigned clients. Delegates to server/services/firm/scope.ts.
 */
export async function resolveAccessibleClientIds(
  userId: string,
  firmRole: string | null
): Promise<string[]> {
  const ctx = await resolveFirmContext({ id: userId, firmRole: firmRole ?? null, isAdmin: false });
  if (!ctx) return [];
  return listAccessibleClientIds(ctx);
}

// ─── Aggregate composer ───────────────────────────────────────────────────────

/**
 * High-level orchestrator for the dashboard endpoint: aggregates summary,
 * health scores, and alert counts in one pass, applying caching when possible.
 */
export async function buildFirmDashboard(
  userId: string,
  companyIds: string[],
  options: { skipCache?: boolean } = {}
): Promise<{
  summary: FirmDashboardSummary;
  healthScores: ClientHealthScore[];
}> {
  const cacheKey = "dashboard_summary";
  // Scope may change while a per-user dashboard is still fresh.
  const scope = [...companyIds].sort().join(",");
  if (!options.skipCache) {
    const cached = await readMetricsCache<{
      scope: string;
      summary: FirmDashboardSummary;
      healthScores: ClientHealthScore[];
    }>(userId, cacheKey);
    if (cached?.scope === scope) {
      return { summary: cached.summary, healthScores: cached.healthScores };
    }
  }

  const [summary, snapshots] = await Promise.all([
    buildDashboardSummary(companyIds),
    buildClientSnapshots(companyIds),
  ]);

  const healthScores = snapshots.map((s) =>
    calculateHealthScore({
      companyId: s.companyId,
      companyName: s.companyName,
      missingDocuments: s.missingDocuments,
      overdueBalance: s.overdueBalance,
      overdueInvoiceCount: s.overdueInvoiceCount,
      vatStatus: s.vatStatus,
      vatReference: s.vatReference,
      vatDueDate: s.vatDueDate,
      receiptBacklog: s.receiptBacklog,
      lastActivityAt: s.lastActivityAt,
      onboardingCompleted: s.onboardingCompleted,
    })
  );

  const avg =
    healthScores.length === 0
      ? 0
      : Math.round(healthScores.reduce((a, h) => a + h.score, 0) / healthScores.length);

  // Pull alert counts from the persisted feed so the dashboard matches the alert UI.
  const [alertCounts] = await db
    .select({
      critical: sql<number>`sum(case when ${firmAlerts.severity} = 'critical' and ${firmAlerts.resolvedAt} is null then 1 else 0 end)`,
      warning: sql<number>`sum(case when ${firmAlerts.severity} = 'warning' and ${firmAlerts.resolvedAt} is null then 1 else 0 end)`,
    })
    .from(firmAlerts)
    .where(
      and(
        eq(firmAlerts.firmId, userId),
        or(isNull(firmAlerts.companyId), inArray(firmAlerts.companyId, companyIds))
      )
    );

  const enrichedSummary: FirmDashboardSummary = {
    ...summary,
    averageHealthScore: avg,
    criticalAlertCount: Number(alertCounts?.critical ?? 0),
    warningAlertCount: Number(alertCounts?.warning ?? 0),
  };

  const result = { summary: enrichedSummary, healthScores };
  if (!options.skipCache) {
    await writeMetricsCache(userId, cacheKey, { scope, ...result });
  }
  return result;
}

// ─── WQ5: e-invoicing state column ────────────────────────────────────────────

/**
 * One e-invoicing state per client for the console column (identity missing, partner not
 * chosen, appoint the partner, awaiting approval, confirmed by the client, connected). With no
 * provider configured "connected" never appears.
 */
export { firmEInvoicingStates as clientEInvoicingStates } from "./einvoice/identity";
