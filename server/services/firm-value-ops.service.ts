import { and, asc, count, desc, eq, gte, inArray, lt, lte, max, sql } from "drizzle-orm";

import { isVatFilingRecorded } from "../../shared/vat-filing-status";
import { isVatRegistered } from "../../shared/vat-registration";
import {
  activeVatReturnFilter,
  vatFilingOutstandingFilter,
  vatFilingVersionOrder,
} from "../tax/vat-filing-filter";
import { db } from "../db";
import { NR_FIRM_ID } from "./firm/scope";
import { normaliseMrrFils } from "./firm/mrr";
import { loadFirmMrrEngagements, type FirmMrrEngagementRow } from "./firm/mrr-population";
import { computeVat201, inputVatFils, outputVatFils } from "../tax/vat-engine";
import { fromFils, toFils } from "../../shared/money";
import { DomainError } from "../errors";
import { createLogger } from "../config/logger";
import { calendarDateKey, isDueDayPast } from "../../shared/uae-date";
import { daysUntil, uaeOverdueCutoff, uaeUpcomingWindowEnd } from "../utils/date";
import { aed, ledgerBalanceCheckByCompany } from "../reporting";
import { addMonths, monthEnd, monthStart, uaeDayStart, uaeToday } from "../reporting/dates";
import {
  firmReceivablesAed,
  firmRevenueAed,
  firmWindowExpensesAed,
} from "./firm/receivables.service";
import {
  anomalyAlerts,
  bankTransactions,
  clientCommunications,
  companies,
  complianceCalendar,
  complianceTasks,
  documentRequirements,
  documents,
  invoices,
  receipts,
  serviceInvoices,
  taxReturnArchive,
  vatReturns,
} from "../../shared/schema";
import { describeAnomalyText, type CopyDescriptor } from "../../shared/server-copy";

type Priority = "critical" | "high" | "medium" | "low";
type ValueLane =
  | "audit_defense"
  | "bank_close"
  | "penalty_prevention"
  | "cash_recovery"
  | "nra_profitability"
  | "compliance_risk"
  | "ai_review"
  | "whatsapp_cockpit"
  | "monthly_cfo_pack"
  | "migration_concierge";

export interface ValueOpsClient {
  companyId: string;
  companyName: string;
  trn: string | null;
  contactEmail: string | null;
  contactPhone: string | null;
  scores: {
    auditDefense: number;
    closeReadiness: number;
    penaltyRisk: number;
    complianceRisk: number;
    migrationReadiness: number;
  };
  money: {
    /** AED, converted per client with fx.convert; null when the books have no rate to AED. */
    revenue90d: number | null;
    expenses90d: number | null;
    /** Null when revenue or expenses is unknown. */
    net90d: number | null;
    /** AED from the settlement rule; null when the books have no rate to AED (unknown, never 0). */
    overdueAr: number | null;
    openAr: number | null;
    vatPayable: number;
    nraMonthlyFee: number;
    nraServiceAr: number;
  };
  workload: {
    missingDocuments: number;
    overdueDocuments: number;
    unpostedReceipts: number;
    unreconciledBankTransactions: number;
    anomalyCount: number;
    reviewerQueueItems: number;
    whatsappQueueItems: number;
  };
  status: {
    latestVatStatus: string | null;
    vatFilingRecorded: boolean;
    vatDueDate: Date | null;
    daysToVatDue: number | null;
    lastBankActivity: Date | null;
    lastClientActivity: Date | null;
    hasBankFeedData: boolean;
    hasArchivedReturn: boolean;
    onboardingCompleted: boolean;
  };
}

export interface ValueOpsOpportunity {
  lane: ValueLane;
  title: string;
  valueMetric: string;
  count: number;
  /** AED; partial when unknownCount > 0. */
  impactAed: number;
  /** Clients left out of impactAed because their A/R has no rate to AED. */
  unknownCount: number;
  topClient: string | null;
}

export interface ValueOpsAction {
  id: string;
  actionKey: string;
  lane: ValueLane;
  priority: Priority;
  companyId: string;
  companyName: string;
  title: string;
  detail: string;
  /** Null when the amount is unknown (no rate to AED). */
  impactAed: number | null;
  href: string;
}

export interface ValueOpsDashboard {
  summary: {
    totalClients: number;
    /** Overdue client A/R in AED; partial when unknownArCount > 0. */
    cashAtRisk: number;
    /** Clients left out of cashAtRisk because their A/R has no rate to AED. */
    unknownArCount: number;
    penaltyRiskClients: number;
    auditPacksReady: number;
    closeReadyClients: number;
    reviewerQueueItems: number;
    whatsappQueueItems: number;
    projectedNraMonthlyRevenue: number;
    nraServiceAr: number;
    migrationBlockers: number;
  };
  opportunities: ValueOpsOpportunity[];
  actions: ValueOpsAction[];
  clients: ValueOpsClient[];
}

export interface ValueOpsOperatingMove {
  lane: ValueLane;
  priority: Priority;
  title: string;
  metric: string;
  detail: string;
  href: string;
}

export interface ValueOpsClientBrief {
  actionKey: string;
  companyId: string;
  companyName: string;
  priority: Priority;
  headline: string;
  whyNow: string;
  /** AED; partial (overdue A/R left out) when arUnknown. */
  commercialImpactAed: number;
  /** True when this client's overdue A/R has no rate to AED, so commercialImpactAed is partial. */
  arUnknown: boolean;
  dueInDays: number | null;
  ownerRole: string;
  recommendedActions: string[];
  healthSignals: string[];
  href: string;
}

export interface ValueOpsActionBrief {
  generatedAt: Date;
  summary: string[];
  operatingMoves: ValueOpsOperatingMove[];
  clientBriefs: ValueOpsClientBrief[];
  servicePlays: ValueOpsOperatingMove[];
}

const logger = createLogger("firm-value-ops-service");

export interface ClientAuditPack {
  company: {
    id: string;
    name: string;
    trn: string | null;
  };
  vatReturn: {
    id: string;
    status: string;
    periodStart: Date;
    periodEnd: Date;
    dueDate: Date;
    payableTax: number;
    ftaReferenceNumber: string | null;
  } | null;
  evidence: Array<{
    label: string;
    status: "ready" | "attention" | "missing";
    count: number;
    detail: string;
  }>;
  reviewerNotes: string[];
}

export interface ClientCfoPack {
  company: {
    id: string;
    name: string;
    trn: string | null;
  };
  period: { start: Date; end: Date };
  metrics: {
    /** AED; null when the client's books have no rate to AED (net is null if either is). */
    revenue: number | null;
    expenses: number | null;
    net: number | null;
    /** AED; null when the client's books have no rate to AED. */
    openAr: number | null;
    overdueAr: number | null;
    vatPayable: number;
  };
  narrative: string[];
  nextActions: string[];
}

export type ReviewItemKind =
  | "bank_match"
  | "receipt_posting"
  | "anomaly"
  | "vat_review"
  | "trial_balance"
  | "document_request";

export interface FirmReviewItem {
  id: string;
  actionKey: string;
  kind: ReviewItemKind;
  priority: Priority;
  companyId: string;
  companyName: string;
  entityId: string;
  entityType: string;
  title: string;
  explanation: string;
  suggestedAction: string;
  /** Anomaly items: the check that raised it and its sentence as key + params (client catalogs). */
  rule?: string | null;
  message?: CopyDescriptor | null;
  confidence: number;
  amountAed: number;
  dueDate: Date | null;
  href: string;
}

type CompanyRow = {
  id: string;
  name: string;
  trnVatNumber: string | null;
  taxRegistrationType: string | null;
  contactEmail: string | null;
  contactPhone: string | null;
  onboardingCompleted: boolean;
  createdAt: Date;
  corporateTaxId: string | null;
};

function asNumber(value: unknown): number {
  if (value === null || value === undefined) return 0;
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function daysSince(date: Date | string | null | undefined, now: Date): number | null {
  if (!date) return null;
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) return null;
  return Math.floor((now.getTime() - d.getTime()) / 86_400_000);
}

function clampScore(score: number): number {
  return Math.max(0, Math.min(100, Math.round(score)));
}

function priorityFromScore(score: number, inverse = false): Priority {
  const risk = inverse ? 100 - score : score;
  if (risk >= 80) return "critical";
  if (risk >= 60) return "high";
  if (risk >= 35) return "medium";
  return "low";
}

function priorityRank(priority: Priority): number {
  return { critical: 4, high: 3, medium: 2, low: 1 }[priority];
}

function priorityFromAmount(amount: number): Priority {
  const absolute = Math.abs(amount);
  if (absolute >= 100_000) return "critical";
  if (absolute >= 25_000) return "high";
  if (absolute >= 5_000) return "medium";
  return "low";
}

function latestDate(...dates: Array<Date | null | undefined>): Date | null {
  let latest: Date | null = null;
  for (const date of dates) {
    if (!date) continue;
    if (!latest || date > latest) latest = date;
  }
  return latest;
}

function topClientBy(
  clients: ValueOpsClient[],
  predicate: (client: ValueOpsClient) => boolean,
  score: (client: ValueOpsClient) => number
): ValueOpsClient | null {
  return clients.filter(predicate).sort((a, b) => score(b) - score(a))[0] ?? null;
}

/** A known AED amount; unknown stays out of sums (callers report the unknown count). */
function knownAed(value: number | null): number {
  return value === null ? 0 : value;
}

/** Sum of known AED amounts in cents (matches sumReceivables); unknown entries are skipped. */
function sumKnownAed(values: Array<number | null>): number {
  let cents = 0;
  for (const v of values) if (v !== null) cents += Math.round(v * 100);
  return cents / 100;
}

/** a - b in AED, exact to the fil (both are 2 dp values). */
function subtractAed(a: number, b: number): number {
  return (Math.round(a * 100) - Math.round(b * 100)) / 100;
}

/**
 * A client has CFO-pack activity when it has revenue or expenses in the window. An unknown
 * (null) figure is a non-zero amount with no rate to AED, so it counts as activity.
 */
function hasCfoActivity(client: ValueOpsClient): boolean {
  const { revenue90d, expenses90d } = client.money;
  return revenue90d === null || expenses90d === null || revenue90d > 0 || expenses90d > 0;
}

/** Unknown overdue A/R is not zero risk: every signal treats it at one severity, "medium". */
function overdueArUnknown(client: ValueOpsClient): boolean {
  return client.money.overdueAr === null;
}

function hasOverdueAr(client: ValueOpsClient): boolean {
  return client.money.overdueAr === null || client.money.overdueAr > 0;
}

function formatAedBrief(value: number): string {
  return `AED ${Math.round(value || 0).toLocaleString("en-AE")}`;
}

function briefPriority(client: ValueOpsClient): Priority {
  const exposure =
    knownAed(client.money.overdueAr) +
    client.money.nraServiceAr +
    Math.max(client.money.vatPayable, 0) +
    client.workload.reviewerQueueItems * 1_500 +
    client.workload.overdueDocuments * 750;

  if (
    client.status.daysToVatDue !== null &&
    client.status.daysToVatDue < 0 &&
    !client.status.vatFilingRecorded
  ) {
    return "critical";
  }
  if (client.scores.complianceRisk >= 80 || exposure >= 100_000) return "critical";
  if (
    client.scores.complianceRisk >= 60 ||
    exposure >= 25_000 ||
    client.workload.reviewerQueueItems >= 8
  )
    return "high";
  if (
    client.scores.complianceRisk >= 35 ||
    exposure >= 5_000 ||
    client.workload.reviewerQueueItems > 0 ||
    overdueArUnknown(client)
  )
    return "medium";
  return "low";
}

/** Partial when the client's overdue A/R is unknown (see `arUnknown` on the brief). */
function clientImpactAed(client: ValueOpsClient): number {
  return Math.round(
    knownAed(client.money.overdueAr) +
      client.money.nraServiceAr +
      Math.max(client.money.vatPayable, 0) +
      client.workload.reviewerQueueItems * 1_500 +
      client.workload.missingDocuments * 500
  );
}

function clientBriefHeadline(client: ValueOpsClient): string {
  if (client.money.overdueAr === null)
    return "Recover overdue receivables (amount unknown: no exchange rate to AED)";
  if (client.money.overdueAr > 0)
    return `Recover ${formatAedBrief(client.money.overdueAr)} overdue from client customers`;
  if (client.money.nraServiceAr > 0)
    return `Collect ${formatAedBrief(client.money.nraServiceAr)} NRA service AR`;
  if (client.workload.reviewerQueueItems > 0)
    return `Clear ${client.workload.reviewerQueueItems} AI review exceptions`;
  if (client.status.daysToVatDue !== null && client.status.daysToVatDue <= 14)
    return "Finish VAT evidence before deadline";
  if (!client.status.onboardingCompleted) return "Complete onboarding and migration readiness";
  return "Prepare monthly CFO pack";
}

function clientWhyNow(client: ValueOpsClient): string {
  const signals: string[] = [];
  if (client.status.daysToVatDue !== null) {
    if (client.status.daysToVatDue < 0)
      signals.push(`VAT is ${Math.abs(client.status.daysToVatDue)} days overdue`);
    else if (client.status.daysToVatDue <= 14)
      signals.push(`VAT due in ${client.status.daysToVatDue} days`);
  }
  if (client.money.overdueAr === null) signals.push("overdue AR (amount unknown, no AED rate)");
  else if (client.money.overdueAr > 0)
    signals.push(`${formatAedBrief(client.money.overdueAr)} overdue AR`);
  if (client.money.nraServiceAr > 0)
    signals.push(`${formatAedBrief(client.money.nraServiceAr)} NRA service AR`);
  if (client.workload.reviewerQueueItems > 0)
    signals.push(`${client.workload.reviewerQueueItems} review items`);
  if (client.workload.missingDocuments > 0)
    signals.push(`${client.workload.missingDocuments} missing documents`);
  if (!client.status.hasBankFeedData) signals.push("no bank statement evidence");
  return signals.slice(0, 4).join(" · ") || "ready for proactive advisory touchpoint";
}

function clientRecommendedActions(client: ValueOpsClient, reviewItems: FirmReviewItem[]): string[] {
  const actions: string[] = [];
  const topReview = reviewItems[0];
  if (topReview) actions.push(topReview.suggestedAction);
  if (client.money.overdueAr === null)
    actions.push("Send collections follow-up for overdue AR (amount unknown: no exchange rate).");
  else if (client.money.overdueAr > 0)
    actions.push(
      `Send collections follow-up for ${formatAedBrief(client.money.overdueAr)} overdue AR.`
    );
  if (client.money.nraServiceAr > 0)
    actions.push(
      `Escalate NRA service AR of ${formatAedBrief(client.money.nraServiceAr)} to billing owner.`
    );
  if (client.workload.missingDocuments > 0)
    actions.push("Send a focused document request for the missing VAT and bank evidence.");
  if (client.status.daysToVatDue !== null && client.status.daysToVatDue <= 14)
    actions.push("Open the audit pack and clear reviewer notes before VAT submission.");
  if (!client.status.onboardingCompleted)
    actions.push("Finish onboarding, TRN capture, and migration checklist.");
  if (actions.length === 0)
    actions.push("Generate the CFO pack and send a proactive monthly check-in.");
  return [...new Set(actions)].slice(0, 4);
}

function clientHealthSignals(client: ValueOpsClient): string[] {
  return [
    `Audit ${client.scores.auditDefense}`,
    `Close ${client.scores.closeReadiness}`,
    `Compliance risk ${client.scores.complianceRisk}`,
    `${client.workload.reviewerQueueItems} reviews`,
    `${client.workload.missingDocuments} docs`,
  ];
}

export async function buildFirmValueOps(
  companyIds: string[],
  now: Date = new Date(),
  // Value ops is NR-only; the service-invoice sums are limited to this firm's own invoices.
  firmId: string = NR_FIRM_ID
): Promise<ValueOpsDashboard> {
  if (companyIds.length === 0) {
    return {
      summary: {
        totalClients: 0,
        cashAtRisk: 0,
        unknownArCount: 0,
        penaltyRiskClients: 0,
        auditPacksReady: 0,
        closeReadyClients: 0,
        reviewerQueueItems: 0,
        whatsappQueueItems: 0,
        projectedNraMonthlyRevenue: 0,
        nraServiceAr: 0,
        migrationBlockers: 0,
      },
      opportunities: [],
      actions: [],
      clients: [],
    };
  }

  const ninetyDaysAgo = new Date(now.getTime() - 90 * 86_400_000);
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 86_400_000);

  const companyRows = (await db
    .select({
      id: companies.id,
      name: companies.name,
      trnVatNumber: companies.trnVatNumber,
      taxRegistrationType: companies.taxRegistrationType,
      contactEmail: companies.contactEmail,
      contactPhone: companies.contactPhone,
      onboardingCompleted: companies.onboardingCompleted,
      createdAt: companies.createdAt,
      corporateTaxId: companies.corporateTaxId,
    })
    .from(companies)
    .where(
      and(
        inArray(companies.id, companyIds),
        eq(companies.companyType, "client"),
        sql`${companies.deletedAt} IS NULL`
      )
    )) as CompanyRow[];

  type InvoiceAggRow = {
    companyId: string;
    invoiceCount90d: string | null;
    lastInvoiceAt: Date | null;
  };
  const invoiceRows = (await db
    .select({
      companyId: invoices.companyId,
      invoiceCount90d: sql<string>`count(*) filter (where ${invoices.date} >= ${ninetyDaysAgo})`,
      lastInvoiceAt: max(invoices.createdAt),
    })
    .from(invoices)
    .where(inArray(invoices.companyId, companyIds))
    .groupBy(invoices.companyId)) as InvoiceAggRow[];
  const invoiceMap = new Map(invoiceRows.map((r) => [r.companyId, r]));
  // Open and overdue A/R (amounts and invoice counts) in AED come from the settlement rule,
  // never from raw invoices.total or raw invoice status.
  const arMap = await firmReceivablesAed(companyIds);
  // 90-day revenue (GL, ex-VAT, net of credit notes: the one firm revenue definition, T-137) and
  // expenses in AED, converted per client with fx.convert; null = no rate to AED, an absent entry
  // = nothing in the window (0).
  const [revenueMap, expenseMap] = await Promise.all([
    firmRevenueAed(companyIds, { from: uaeToday(ninetyDaysAgo), to: uaeToday(now) }),
    firmWindowExpensesAed(companyIds, { from: ninetyDaysAgo }),
  ]);

  type ReceiptAggRow = {
    companyId: string;
    unposted: string | null;
    autoPosted: string | null;
    receiptCount90d: string | null;
    lastReceiptAt: Date | null;
  };
  const receiptRows = (await db
    .select({
      companyId: receipts.companyId,
      unposted: sql<string>`count(*) filter (where ${receipts.posted} = false)`,
      autoPosted: sql<string>`count(*) filter (where ${receipts.autoPosted} = true and ${receipts.createdAt} >= ${ninetyDaysAgo})`,
      receiptCount90d: sql<string>`count(*) filter (where ${receipts.createdAt} >= ${ninetyDaysAgo})`,
      lastReceiptAt: max(receipts.createdAt),
    })
    .from(receipts)
    .where(inArray(receipts.companyId, companyIds))
    .groupBy(receipts.companyId)) as ReceiptAggRow[];
  const receiptMap = new Map(receiptRows.map((r) => [r.companyId, r]));

  type BankAggRow = {
    companyId: string;
    total: number;
    unreconciled: string | null;
    suggested: string | null;
    lastBankAt: Date | null;
  };
  const bankRows = (await db
    .select({
      companyId: bankTransactions.companyId,
      total: count(),
      unreconciled: sql<string>`count(*) filter (where ${bankTransactions.isReconciled} = false)`,
      suggested: sql<string>`count(*) filter (where ${bankTransactions.matchStatus} = 'suggested')`,
      lastBankAt: max(bankTransactions.transactionDate),
    })
    .from(bankTransactions)
    .where(inArray(bankTransactions.companyId, companyIds))
    .groupBy(bankTransactions.companyId)) as BankAggRow[];
  const bankMap = new Map(bankRows.map((r) => [r.companyId, r]));

  type RequirementAggRow = {
    companyId: string;
    missing: string | null;
    overdue: string | null;
  };
  const requirementRows = (await db
    .select({
      companyId: documentRequirements.companyId,
      missing: sql<string>`count(*) filter (where ${documentRequirements.status} in ('pending', 'requested', 'overdue'))`,
      // Received/waived requirements are closed even when their due date passed.
      overdue: sql<string>`count(*) filter (where ${documentRequirements.status} = 'overdue' or (${documentRequirements.dueDate} < ${uaeOverdueCutoff(now)} and ${documentRequirements.status} in ('pending', 'requested')))`,
    })
    .from(documentRequirements)
    .where(inArray(documentRequirements.companyId, companyIds))
    .groupBy(documentRequirements.companyId)) as RequirementAggRow[];
  const requirementMap = new Map(requirementRows.map((r) => [r.companyId, r]));

  type DocumentAggRow = {
    companyId: string;
    total: number;
    bankStatements: string | null;
    vatCertificates: string | null;
    auditReports: string | null;
    tradeLicenses: string | null;
  };
  const documentRows = (await db
    .select({
      companyId: documents.companyId,
      total: count(),
      bankStatements: sql<string>`count(*) filter (where ${documents.category} = 'bank_statement' and ${documents.isArchived} = false)`,
      vatCertificates: sql<string>`count(*) filter (where ${documents.category} = 'tax_certificate' and ${documents.isArchived} = false)`,
      auditReports: sql<string>`count(*) filter (where ${documents.category} = 'audit_report' and ${documents.isArchived} = false)`,
      tradeLicenses: sql<string>`count(*) filter (where ${documents.category} = 'trade_license' and ${documents.isArchived} = false)`,
    })
    .from(documents)
    .where(inArray(documents.companyId, companyIds))
    .groupBy(documents.companyId)) as DocumentAggRow[];
  const documentMap = new Map(documentRows.map((r) => [r.companyId, r]));

  type ComplianceAggRow = {
    companyId: string;
    openTasks: string | null;
    overdueTasks: string | null;
  };
  const complianceRows = (await db
    .select({
      companyId: complianceTasks.companyId,
      openTasks: sql<string>`count(*) filter (where ${complianceTasks.status} in ('pending', 'in_progress', 'overdue'))`,
      overdueTasks: sql<string>`count(*) filter (where ${complianceTasks.status} = 'overdue' or (${complianceTasks.dueDate} < ${uaeOverdueCutoff(now)} and coalesce(${complianceTasks.status}, 'pending') in ('pending', 'in_progress')))`,
    })
    .from(complianceTasks)
    .where(inArray(complianceTasks.companyId, companyIds))
    .groupBy(complianceTasks.companyId)) as ComplianceAggRow[];
  const complianceMap = new Map(complianceRows.map((r) => [r.companyId, r]));

  type CalendarAggRow = {
    companyId: string;
    overdue: string | null;
  };
  const calendarRows = (await db
    .select({
      companyId: complianceCalendar.companyId,
      // W4-A carry-over: completed / dismissed obligations are never overdue.
      overdue: sql<string>`count(*) filter (where ${complianceCalendar.status} = 'overdue' or (${complianceCalendar.eventDate} < ${uaeOverdueCutoff(now)} and ${complianceCalendar.status} = 'upcoming'))`,
    })
    .from(complianceCalendar)
    .where(inArray(complianceCalendar.companyId, companyIds))
    .groupBy(complianceCalendar.companyId)) as CalendarAggRow[];
  const calendarMap = new Map(calendarRows.map((r) => [r.companyId, r]));

  const latestVatSub = db
    .select({
      companyId: vatReturns.companyId,
      maxPeriodEnd: max(vatReturns.periodEnd).as("max_period_end"),
    })
    .from(vatReturns)
    .where(and(inArray(vatReturns.companyId, companyIds), activeVatReturnFilter))
    .groupBy(vatReturns.companyId)
    .as("latest_value_ops_vat");

  type VatRow = {
    companyId: string;
    id: string;
    status: string;
    ftaReferenceNumber: string | null;
    dueDate: Date;
    periodStart: Date;
    periodEnd: Date;
    payableTax: number;
  };
  const [vatRows, outstandingVatRows] = await Promise.all([
    db
      .select({
        companyId: vatReturns.companyId,
        id: vatReturns.id,
        status: vatReturns.status,
        ftaReferenceNumber: vatReturns.ftaReferenceNumber,
        dueDate: vatReturns.dueDate,
        periodStart: vatReturns.periodStart,
        periodEnd: vatReturns.periodEnd,
        payableTax: vatReturns.box14PayableTax,
      })
      .from(vatReturns)
      .innerJoin(
        latestVatSub,
        and(
          eq(vatReturns.companyId, latestVatSub.companyId),
          eq(vatReturns.periodEnd, latestVatSub.maxPeriodEnd),
          activeVatReturnFilter
        )
      ) as Promise<VatRow[]>,
    db
      .selectDistinctOn([vatReturns.companyId], {
        companyId: vatReturns.companyId,
        id: vatReturns.id,
        status: vatReturns.status,
        ftaReferenceNumber: vatReturns.ftaReferenceNumber,
        dueDate: vatReturns.dueDate,
        periodStart: vatReturns.periodStart,
        periodEnd: vatReturns.periodEnd,
        payableTax: vatReturns.box14PayableTax,
      })
      .from(vatReturns)
      .where(and(inArray(vatReturns.companyId, companyIds), vatFilingOutstandingFilter))
      .orderBy(vatReturns.companyId, asc(vatReturns.dueDate), asc(vatReturns.periodEnd)) as Promise<
      VatRow[]
    >,
  ]);
  const vatMap = new Map(vatRows.map((r) => [r.companyId, r]));
  const outstandingVatMap = new Map(outstandingVatRows.map((r) => [r.companyId, r]));

  type ArchiveAggRow = { companyId: string; filedReturns: number; latestFiledAt: Date | null };
  const archiveRows = (await db
    .select({
      companyId: taxReturnArchive.companyId,
      filedReturns: count(),
      latestFiledAt: max(taxReturnArchive.filingDate),
    })
    .from(taxReturnArchive)
    .where(
      and(inArray(taxReturnArchive.companyId, companyIds), eq(taxReturnArchive.returnType, "vat"))
    )
    .groupBy(taxReturnArchive.companyId)) as ArchiveAggRow[];
  const archiveMap = new Map(archiveRows.map((r) => [r.companyId, r]));

  type AnomalyAggRow = { companyId: string; open: number; critical: string | null };
  const anomalyRows = (await db
    .select({
      companyId: anomalyAlerts.companyId,
      open: count(),
      critical: sql<string>`count(*) filter (where ${anomalyAlerts.severity} in ('high', 'critical'))`,
    })
    .from(anomalyAlerts)
    .where(and(inArray(anomalyAlerts.companyId, companyIds), eq(anomalyAlerts.isResolved, false)))
    .groupBy(anomalyAlerts.companyId)) as AnomalyAggRow[];
  const anomalyMap = new Map(anomalyRows.map((r) => [r.companyId, r]));

  const trialMap = await ledgerBalanceCheckByCompany(companyIds);

  // Per-company monthly fee is the cycle-normalised MRR (T-394, services/firm/mrr.ts) over all of
  // the company's active engagements.
  // One population for every MRR figure (T-442, services/firm/mrr-population.ts): this firm's own
  // active engagements on non-deleted companies of any type.
  const engagementFeeRows = await loadFirmMrrEngagements(firmId, companyIds);
  const engagementRowsByCompany = new Map<string, FirmMrrEngagementRow[]>();
  for (const r of engagementFeeRows) {
    const list = engagementRowsByCompany.get(r.companyId);
    if (list) list.push(r);
    else engagementRowsByCompany.set(r.companyId, [r]);
  }
  // Per-company fee: every active engagement normalised together, rounded half-up once (T-431).
  // A company is "priced" only when the normalised fee is above zero, so a fee on an unknown or
  // one-off cycle stays unpriced, exactly as in totalMRR.
  const engagementMap = new Map<string, { monthlyFee: number }>();
  for (const [companyId, rows] of engagementRowsByCompany) {
    engagementMap.set(companyId, { monthlyFee: normaliseMrrFils(rows) / 100 });
  }

  type ServiceArRow = { companyId: string; openAr: string | null };
  const serviceArRows = (await db
    .select({
      companyId: serviceInvoices.companyId,
      openAr: sql<string>`sum(case when ${serviceInvoices.status} in ('sent', 'overdue') then ${serviceInvoices.total} - coalesce(${serviceInvoices.paidAmount}, 0) else 0 end)`,
    })
    .from(serviceInvoices)
    .where(and(inArray(serviceInvoices.companyId, companyIds), eq(serviceInvoices.firmId, firmId)))
    .groupBy(serviceInvoices.companyId)) as ServiceArRow[];
  const serviceArMap = new Map(serviceArRows.map((r) => [r.companyId, r]));

  type CommAggRow = { companyId: string; outbound30d: string | null; inbound30d: string | null };
  const commRows = (await db
    .select({
      companyId: clientCommunications.companyId,
      outbound30d: sql<string>`count(*) filter (where ${clientCommunications.direction} = 'outbound' and ${clientCommunications.sentAt} >= ${thirtyDaysAgo})`,
      inbound30d: sql<string>`count(*) filter (where ${clientCommunications.direction} = 'inbound' and ${clientCommunications.sentAt} >= ${thirtyDaysAgo})`,
    })
    .from(clientCommunications)
    .where(inArray(clientCommunications.companyId, companyIds))
    .groupBy(clientCommunications.companyId)) as CommAggRow[];
  const commMap = new Map(commRows.map((r) => [r.companyId, r]));

  const projectedNraMonthlyRevenue = normaliseMrrFils(engagementFeeRows) / 100;
  const clients: ValueOpsClient[] = companyRows.map((company) => {
    const invoice = invoiceMap.get(company.id);
    const receipt = receiptMap.get(company.id);
    const bank = bankMap.get(company.id);
    const req = requirementMap.get(company.id);
    const doc = documentMap.get(company.id);
    const comp = complianceMap.get(company.id);
    const cal = calendarMap.get(company.id);
    const vatRegistered = isVatRegistered(company);
    const vat = vatRegistered
      ? vatMap.get(company.id)
      : (outstandingVatMap.get(company.id) ?? vatMap.get(company.id));
    const archive = archiveMap.get(company.id);
    const anomaly = anomalyMap.get(company.id);
    const trial = trialMap.get(company.id);
    const engagement = engagementMap.get(company.id);
    const serviceAr = serviceArMap.get(company.id);
    const comm = commMap.get(company.id);

    // A missing entry is 0 (nothing in the window); a present null is unknown (no rate to AED).
    const revenueEntry = revenueMap.get(company.id);
    const expenseEntry = expenseMap.get(company.id);
    const revenue90d = revenueEntry === undefined ? 0 : revenueEntry;
    const expenses90d = expenseEntry === undefined ? 0 : expenseEntry;
    const net90d =
      revenue90d === null || expenses90d === null ? null : subtractAed(revenue90d, expenses90d);
    const ar = arMap.get(company.id);
    const openAr = ar ? ar.open : 0;
    const overdueAr = ar ? ar.overdue : 0;
    // Overdue invoices by the settlement rule (open balance, due date or invoice date + 30).
    const overdueInvoiceCount = ar ? ar.overdueCount : 0;
    const unpostedReceipts = asNumber(receipt?.unposted);
    const missingDocuments = asNumber(req?.missing);
    const overdueDocuments = asNumber(req?.overdue);
    const unreconciledBankTransactions = asNumber(bank?.unreconciled);
    const bankSuggested = asNumber(bank?.suggested);
    const anomalyCount = asNumber(anomaly?.open);
    const criticalAnomalies = asNumber(anomaly?.critical);
    const overdueTasks = asNumber(comp?.overdueTasks) + asNumber(cal?.overdue);
    const daysToVatDue = daysUntil(vat?.dueDate, now);
    const vatOpen = !isVatFilingRecorded(vat?.status ?? "", vat?.ftaReferenceNumber);
    const vatExpected = vatRegistered || (Boolean(vat) && vatOpen);
    const vatOverdue = vatOpen && daysToVatDue !== null && daysToVatDue < 0;
    const vatDueSoon = vatOpen && daysToVatDue !== null && daysToVatDue <= 14;
    const trialDiscrepancy = aed(trial?.differenceFils ?? 0);
    const lastClientActivity = latestDate(
      invoice?.lastInvoiceAt,
      receipt?.lastReceiptAt,
      bank?.lastBankAt,
      trial?.lastJournalAt,
      company.createdAt
    );
    const inactiveDays = daysSince(lastClientActivity, now);
    const hasArchivedReturn = asNumber(archive?.filedReturns) > 0;
    const hasBankFeedData = (bank?.total ?? 0) > 0;

    const auditDefense = clampScore(
      100 -
        (vatExpected && !company.trnVatNumber ? 18 : 0) -
        (vatExpected && !vat ? 18 : 0) -
        (vatExpected && vatOpen ? 10 : 0) -
        (!hasArchivedReturn ? 10 : 0) -
        (asNumber(doc?.bankStatements) === 0 ? 10 : 0) -
        Math.min(missingDocuments * 4, 20) -
        (criticalAnomalies > 0 ? 14 : 0)
    );
    const closeReadiness = clampScore(
      100 -
        Math.min(unreconciledBankTransactions * 2, 30) -
        Math.min(unpostedReceipts * 3, 25) -
        (trialDiscrepancy > 0.01 ? 25 : 0) -
        (!hasBankFeedData ? 10 : 0) -
        (inactiveDays !== null && inactiveDays > 45 ? 10 : 0)
    );
    const penaltyRisk = clampScore(
      (vatOverdue ? 45 : vatDueSoon ? 28 : 0) +
        Math.min(overdueDocuments * 10, 25) +
        Math.min(overdueTasks * 12, 30) +
        (vatExpected && !company.trnVatNumber ? 10 : 0) +
        (!company.corporateTaxId ? 5 : 0)
    );
    const complianceRisk = clampScore(
      penaltyRisk +
        Math.min(missingDocuments * 5, 25) +
        Math.min(anomalyCount * 7, 25) +
        (asNumber(doc?.tradeLicenses) === 0 ? 8 : 0)
    );
    const migrationReadiness = clampScore(
      100 -
        (vatExpected && !company.trnVatNumber ? 15 : 0) -
        (!company.contactEmail && !company.contactPhone ? 12 : 0) -
        (!hasBankFeedData ? 18 : 0) -
        (asNumber(invoice?.invoiceCount90d) === 0 ? 12 : 0) -
        (asNumber(receipt?.receiptCount90d) === 0 ? 12 : 0) -
        (!company.onboardingCompleted ? 14 : 0) -
        (asNumber(doc?.total) === 0 ? 10 : 0)
    );

    const reviewerQueueItems =
      unpostedReceipts +
      unreconciledBankTransactions +
      bankSuggested +
      anomalyCount +
      (vatDueSoon || vatOverdue ? 1 : 0) +
      (trialDiscrepancy > 0.01 ? 1 : 0);
    const whatsappQueueItems =
      missingDocuments +
      overdueInvoiceCount +
      (vatDueSoon || vatOverdue ? 1 : 0) +
      (asNumber(comm?.outbound30d) === 0 && (missingDocuments > 0 || overdueInvoiceCount > 0)
        ? 1
        : 0);

    return {
      companyId: company.id,
      companyName: company.name,
      trn: company.trnVatNumber,
      contactEmail: company.contactEmail,
      contactPhone: company.contactPhone,
      scores: {
        auditDefense,
        closeReadiness,
        penaltyRisk,
        complianceRisk,
        migrationReadiness,
      },
      money: {
        revenue90d,
        expenses90d,
        net90d,
        overdueAr,
        openAr,
        vatPayable: asNumber(vat?.payableTax),
        nraMonthlyFee: asNumber(engagement?.monthlyFee),
        nraServiceAr: asNumber(serviceAr?.openAr),
      },
      workload: {
        missingDocuments,
        overdueDocuments,
        unpostedReceipts,
        unreconciledBankTransactions,
        anomalyCount,
        reviewerQueueItems,
        whatsappQueueItems,
      },
      status: {
        latestVatStatus: vat?.status ?? null,
        vatFilingRecorded: !vatOpen,
        vatDueDate: vat?.dueDate ?? null,
        daysToVatDue,
        lastBankActivity: bank?.lastBankAt ?? null,
        lastClientActivity,
        hasBankFeedData,
        hasArchivedReturn,
        onboardingCompleted: company.onboardingCompleted,
      },
    };
  });

  const actionCandidates: ValueOpsAction[] = clients.flatMap((client) => {
    const actions: ValueOpsAction[] = [];
    if (client.scores.penaltyRisk >= 35) {
      actions.push({
        id: `${client.companyId}:penalty`,
        actionKey: `value_ops:penalty_prevention:${client.companyId}`,
        lane: "penalty_prevention",
        priority: priorityFromScore(client.scores.penaltyRisk),
        companyId: client.companyId,
        companyName: client.companyName,
        title: "Prevent filing or document penalty",
        detail: `${client.workload.overdueDocuments} overdue docs, VAT due ${client.status.daysToVatDue ?? "unknown"} days`,
        impactAed: Math.max(client.money.vatPayable, 0),
        href: `/firm/clients/${client.companyId}`,
      });
    }
    if (client.money.overdueAr === null || client.money.overdueAr > 0) {
      const overdueAr = client.money.overdueAr;
      actions.push({
        id: `${client.companyId}:cash`,
        actionKey: `value_ops:cash_recovery:${client.companyId}`,
        lane: "cash_recovery",
        // Unknown (no rate to AED) is "medium": the lowest known severity, never zero risk.
        priority:
          overdueAr !== null && overdueAr >= 100_000
            ? "critical"
            : overdueAr !== null && overdueAr >= 25_000
              ? "high"
              : "medium",
        companyId: client.companyId,
        companyName: client.companyName,
        title: "Recover overdue receivables",
        detail: `${client.workload.whatsappQueueItems} collection or document messages ready`,
        impactAed: overdueAr,
        href: `/firm/clients/${client.companyId}`,
      });
    }
    if (client.scores.closeReadiness < 75) {
      actions.push({
        id: `${client.companyId}:close`,
        actionKey: `value_ops:bank_close:${client.companyId}`,
        lane: "bank_close",
        priority: priorityFromScore(client.scores.closeReadiness, true),
        companyId: client.companyId,
        companyName: client.companyName,
        title: "Unblock month-end close",
        detail: `${client.workload.unreconciledBankTransactions} bank items, ${client.workload.unpostedReceipts} receipts need review`,
        impactAed: 0,
        href: `/firm/clients/${client.companyId}`,
      });
    }
    if (client.scores.auditDefense < 80) {
      actions.push({
        id: `${client.companyId}:audit`,
        actionKey: `value_ops:audit_defense:${client.companyId}`,
        lane: "audit_defense",
        priority: priorityFromScore(client.scores.auditDefense, true),
        companyId: client.companyId,
        companyName: client.companyName,
        title: "Complete audit defense evidence",
        detail: `${client.workload.missingDocuments} missing documents; archived return ${client.status.hasArchivedReturn ? "ready" : "missing"}`,
        impactAed: client.money.vatPayable,
        href: `/firm/value-ops?client=${client.companyId}`,
      });
    }
    return actions;
  });

  const actions = actionCandidates
    .sort((a, b) => {
      const priorityRank: Record<Priority, number> = { critical: 4, high: 3, medium: 2, low: 1 };
      return (
        priorityRank[b.priority] - priorityRank[a.priority] ||
        knownAed(b.impactAed) - knownAed(a.impactAed)
      );
    })
    .slice(0, 12);

  const penaltyTop = topClientBy(
    clients,
    (c) => c.scores.penaltyRisk >= 35,
    (c) => c.scores.penaltyRisk
  );
  const cashTop = topClientBy(
    clients,
    (c) => c.money.overdueAr === null || c.money.overdueAr > 0,
    (c) => knownAed(c.money.overdueAr)
  );
  const closeTop = topClientBy(
    clients,
    (c) => c.scores.closeReadiness < 75,
    (c) => 100 - c.scores.closeReadiness
  );
  const auditTop = topClientBy(
    clients,
    (c) => c.scores.auditDefense < 80,
    (c) => 100 - c.scores.auditDefense
  );
  const riskTop = topClientBy(
    clients,
    (c) => c.scores.complianceRisk >= 45,
    (c) => c.scores.complianceRisk
  );
  const reviewTop = topClientBy(
    clients,
    (c) => c.workload.reviewerQueueItems > 0,
    (c) => c.workload.reviewerQueueItems
  );
  const whatsappTop = topClientBy(
    clients,
    (c) => c.workload.whatsappQueueItems > 0,
    (c) => c.workload.whatsappQueueItems
  );
  const cfoTop = topClientBy(
    clients,
    hasCfoActivity,
    (c) => knownAed(c.money.revenue90d) + knownAed(c.money.expenses90d)
  );
  const migrationTop = topClientBy(
    clients,
    (c) => c.scores.migrationReadiness < 75,
    (c) => 100 - c.scores.migrationReadiness
  );
  const profitTop = topClientBy(
    clients,
    (c) => c.money.nraMonthlyFee === 0 || c.money.nraServiceAr > 0,
    (c) => c.money.nraServiceAr + (c.money.nraMonthlyFee === 0 ? 1_000 : 0)
  );

  const opportunities: ValueOpsOpportunity[] = [
    {
      lane: "audit_defense",
      title: "FTA audit defense packs",
      valueMetric: `${clients.filter((c) => c.scores.auditDefense >= 80).length} ready`,
      count: clients.filter((c) => c.scores.auditDefense < 80).length,
      impactAed: clients.reduce(
        (sumAed, c) => sumAed + (c.scores.auditDefense < 80 ? c.money.vatPayable : 0),
        0
      ),
      unknownCount: 0,
      topClient: auditTop?.companyName ?? null,
    },
    {
      lane: "bank_close",
      title: "Month-end bank reconciliation",
      valueMetric: `${clients.filter((c) => c.scores.closeReadiness >= 80).length} close-ready`,
      count: clients.filter((c) => c.scores.closeReadiness < 80).length,
      impactAed: 0,
      unknownCount: 0,
      topClient: closeTop?.companyName ?? null,
    },
    {
      lane: "penalty_prevention",
      title: "Penalty prevention engine",
      valueMetric: `${clients.filter((c) => c.scores.penaltyRisk >= 35).length} clients at risk`,
      count: clients.filter((c) => c.scores.penaltyRisk >= 35).length,
      impactAed: clients.reduce(
        (sumAed, c) => sumAed + (c.scores.penaltyRisk >= 35 ? c.money.vatPayable : 0),
        0
      ),
      unknownCount: 0,
      topClient: penaltyTop?.companyName ?? null,
    },
    {
      lane: "cash_recovery",
      title: "AR cash recovery workflow",
      valueMetric: `${clients.filter(hasOverdueAr).length} clients`,
      count: clients.filter(hasOverdueAr).length,
      impactAed: sumKnownAed(clients.map((c) => c.money.overdueAr)),
      unknownCount: clients.filter(overdueArUnknown).length,
      topClient: cashTop?.companyName ?? null,
    },
    {
      lane: "nra_profitability",
      title: "NRA client profitability",
      valueMetric: `${clients.filter((c) => c.money.nraMonthlyFee > 0).length} priced clients`,
      count: clients.filter((c) => c.money.nraMonthlyFee === 0 || c.money.nraServiceAr > 0).length,
      impactAed: clients.reduce((sumAed, c) => sumAed + c.money.nraServiceAr, 0),
      unknownCount: 0,
      topClient: profitTop?.companyName ?? null,
    },
    {
      lane: "compliance_risk",
      title: "Compliance risk scoring",
      valueMetric: `${clients.filter((c) => c.scores.complianceRisk >= 45).length} high-risk clients`,
      count: clients.filter((c) => c.scores.complianceRisk >= 45).length,
      impactAed: clients.reduce(
        (sumAed, c) => sumAed + (c.scores.complianceRisk >= 45 ? c.money.vatPayable : 0),
        0
      ),
      unknownCount: 0,
      topClient: riskTop?.companyName ?? null,
    },
    {
      lane: "ai_review",
      title: "AI reviewer queue",
      valueMetric: `${clients.reduce((sumCount, c) => sumCount + c.workload.reviewerQueueItems, 0)} review items`,
      count: clients.filter((c) => c.workload.reviewerQueueItems > 0).length,
      impactAed: 0,
      unknownCount: 0,
      topClient: reviewTop?.companyName ?? null,
    },
    {
      lane: "whatsapp_cockpit",
      title: "Owner WhatsApp cockpit",
      valueMetric: `${clients.reduce((sumCount, c) => sumCount + c.workload.whatsappQueueItems, 0)} messages ready`,
      count: clients.filter((c) => c.workload.whatsappQueueItems > 0).length,
      impactAed: sumKnownAed(
        clients.map((c) => (c.workload.whatsappQueueItems > 0 ? c.money.overdueAr : 0))
      ),
      unknownCount: clients.filter((c) => c.workload.whatsappQueueItems > 0 && overdueArUnknown(c))
        .length,
      topClient: whatsappTop?.companyName ?? null,
    },
    {
      lane: "monthly_cfo_pack",
      title: "Monthly CFO packs",
      valueMetric: `${clients.filter(hasCfoActivity).length} pack-ready`,
      count: clients.filter(hasCfoActivity).length,
      // Partial: a client whose net is unknown (no rate to AED) is counted, not summed.
      impactAed: sumKnownAed(
        clients.map((c) => (c.money.net90d === null ? null : Math.max(c.money.net90d, 0)))
      ),
      unknownCount: clients.filter((c) => c.money.net90d === null).length,
      topClient: cfoTop?.companyName ?? null,
    },
    {
      lane: "migration_concierge",
      title: "Migration/import concierge",
      valueMetric: `${clients.filter((c) => c.scores.migrationReadiness < 75).length} onboarding blockers`,
      count: clients.filter((c) => c.scores.migrationReadiness < 75).length,
      impactAed: clients.reduce(
        (sumAed, c) => sumAed + (c.scores.migrationReadiness < 75 ? c.money.nraMonthlyFee : 0),
        0
      ),
      unknownCount: 0,
      topClient: migrationTop?.companyName ?? null,
    },
  ];

  return {
    summary: {
      totalClients: clients.length,
      cashAtRisk: sumKnownAed(clients.map((c) => c.money.overdueAr)),
      // Labels cashAtRisk (an overdue total), so only an unknown overdue figure counts.
      unknownArCount: clients.filter((c) => c.money.overdueAr === null).length,
      penaltyRiskClients: clients.filter((c) => c.scores.penaltyRisk >= 35).length,
      auditPacksReady: clients.filter((c) => c.scores.auditDefense >= 80).length,
      closeReadyClients: clients.filter((c) => c.scores.closeReadiness >= 80).length,
      reviewerQueueItems: clients.reduce(
        (sumCount, c) => sumCount + c.workload.reviewerQueueItems,
        0
      ),
      whatsappQueueItems: clients.reduce(
        (sumCount, c) => sumCount + c.workload.whatsappQueueItems,
        0
      ),
      // Normalised over the firm's own active engagements on non-deleted companies of any type
      // (the shared population, services/firm/mrr-population.ts) and rounded half-up ONCE on the
      // total. It therefore equals /api/firm/analytics/revenue totalMRR exactly (T-394/T-431/
      // T-442), including linked customer-type organisations that the clients list omits; it is
      // not a sum of the per-client rounded figures.
      projectedNraMonthlyRevenue,
      nraServiceAr: clients.reduce((sumAed, c) => sumAed + c.money.nraServiceAr, 0),
      migrationBlockers: clients.filter((c) => c.scores.migrationReadiness < 75).length,
    },
    opportunities,
    actions,
    clients,
  };
}

export async function buildFirmActionBrief(
  companyIds: string[],
  now: Date = new Date()
): Promise<ValueOpsActionBrief> {
  const [dashboard, reviewQueue] = await Promise.all([
    buildFirmValueOps(companyIds, now),
    buildFirmReviewQueue(companyIds, now),
  ]);

  const reviewByCompany = new Map<string, FirmReviewItem[]>();
  for (const item of reviewQueue) {
    const current = reviewByCompany.get(item.companyId) ?? [];
    current.push(item);
    reviewByCompany.set(item.companyId, current);
  }

  // A partial A/R total says so: clients with no rate to AED are left out of the figure.
  const unknownArNote =
    dashboard.summary.unknownArCount > 0
      ? ` (excluding ${dashboard.summary.unknownArCount} clients with no exchange rate)`
      : "";

  const clientBriefs = dashboard.clients
    .map((client) => {
      const reviewItems = reviewByCompany.get(client.companyId) ?? [];
      const dueInDays = client.status.daysToVatDue;
      const priority = briefPriority(client);
      const commercialImpactAed = clientImpactAed(client);
      const ownerRole =
        client.money.nraServiceAr > 0 || hasOverdueAr(client)
          ? "Client success"
          : client.workload.reviewerQueueItems > 0
            ? "Reviewer"
            : client.scores.complianceRisk >= 45
              ? "Tax lead"
              : "Account manager";

      return {
        actionKey: `value_ops:client_brief:${client.companyId}`,
        companyId: client.companyId,
        companyName: client.companyName,
        priority,
        headline: clientBriefHeadline(client),
        whyNow: clientWhyNow(client),
        commercialImpactAed,
        arUnknown: overdueArUnknown(client),
        dueInDays,
        ownerRole,
        recommendedActions: clientRecommendedActions(client, reviewItems),
        healthSignals: clientHealthSignals(client),
        href: `/firm/clients/${client.companyId}`,
      };
    })
    .filter((brief) => brief.priority !== "low" || brief.commercialImpactAed > 0)
    .sort((a, b) => {
      const rankDelta = priorityRank(b.priority) - priorityRank(a.priority);
      if (rankDelta !== 0) return rankDelta;
      return b.commercialImpactAed - a.commercialImpactAed;
    })
    .slice(0, 10);

  const operatingMoveCandidates: ValueOpsOperatingMove[] = [
    {
      lane: "cash_recovery",
      priority:
        dashboard.summary.cashAtRisk >= 100_000
          ? "critical"
          : dashboard.summary.cashAtRisk > 0
            ? "high"
            : dashboard.summary.unknownArCount > 0
              ? "medium"
              : "low",
      title: "Recover client cash",
      metric: `${formatAedBrief(dashboard.summary.cashAtRisk)}${unknownArNote}`,
      detail: "Prioritize clients with overdue AR and ready communication queues.",
      href: "/firm/value-ops",
    },
    {
      lane: "ai_review",
      priority:
        dashboard.summary.reviewerQueueItems >= 25
          ? "critical"
          : dashboard.summary.reviewerQueueItems > 0
            ? "high"
            : "low",
      title: "Clear AI review exceptions",
      metric: `${dashboard.summary.reviewerQueueItems} items`,
      detail:
        "Work the highest-confidence bank, receipt, VAT, anomaly, and document exceptions first.",
      href: "/firm/value-ops",
    },
    {
      lane: "penalty_prevention",
      priority: dashboard.summary.penaltyRiskClients > 0 ? "high" : "low",
      title: "Prevent filing penalties",
      metric: `${dashboard.summary.penaltyRiskClients} clients`,
      detail:
        "Open audit packs for clients with VAT deadlines, missing evidence, or unresolved anomalies.",
      href: "/firm/value-ops",
    },
    {
      lane: "migration_concierge",
      priority: dashboard.summary.migrationBlockers > 0 ? "medium" : "low",
      title: "Finish onboarding blockers",
      metric: `${dashboard.summary.migrationBlockers} clients`,
      detail: "Move incomplete clients through TRN, bank evidence, and opening-balance readiness.",
      href: "/firm/clients",
    },
  ];
  const operatingMoves = operatingMoveCandidates.filter((move) => move.priority !== "low");

  const servicePlayCandidates: ValueOpsOperatingMove[] = [
    {
      lane: "monthly_cfo_pack",
      priority: dashboard.summary.closeReadyClients > 0 ? "medium" : "low",
      title: "Ship CFO packs",
      metric: `${dashboard.summary.closeReadyClients} close-ready`,
      detail: "Turn clean books into advisory output clients can understand and act on.",
      href: "/firm/value-ops",
    },
    {
      lane: "nra_profitability",
      priority: dashboard.summary.nraServiceAr > 0 ? "high" : "low",
      title: "Protect NRA revenue",
      metric: formatAedBrief(dashboard.summary.nraServiceAr),
      detail: "Collect open service invoices and flag unpriced active engagements.",
      href: "/firm/value-ops",
    },
    {
      lane: "whatsapp_cockpit",
      priority: dashboard.summary.whatsappQueueItems > 0 ? "medium" : "low",
      title: "Send owner nudges",
      metric: `${dashboard.summary.whatsappQueueItems} messages`,
      detail: "Use WhatsApp follow-ups for missing documents, collections, and approval reminders.",
      href: "/firm/comms",
    },
  ];
  const servicePlays = servicePlayCandidates.filter((move) => move.priority !== "low");

  const topClient = clientBriefs[0];
  const summary = [
    `${formatAedBrief(dashboard.summary.cashAtRisk + dashboard.summary.nraServiceAr)} is exposed across client AR and NRA service AR${unknownArNote}.`,
    `${dashboard.summary.reviewerQueueItems} AI review items and ${dashboard.summary.penaltyRiskClients} penalty-risk clients need attention.`,
    topClient
      ? `Next best move: ${topClient.companyName} — ${topClient.headline}.`
      : "No urgent client move is currently above the action threshold.",
  ];

  return {
    generatedAt: now,
    summary,
    operatingMoves,
    clientBriefs,
    servicePlays,
  };
}

export async function buildClientAuditPack(
  companyId: string,
  now: Date = new Date()
): Promise<ClientAuditPack | null> {
  const [company] = (await db
    .select({ id: companies.id, name: companies.name, trn: companies.trnVatNumber })
    .from(companies)
    .where(
      and(
        eq(companies.id, companyId),
        eq(companies.companyType, "client"),
        sql`${companies.deletedAt} IS NULL`
      )
    )
    .limit(1)) as Array<{ id: string; name: string; trn: string | null }>;
  if (!company) return null;

  const [vat] = (await db
    .select({
      id: vatReturns.id,
      status: vatReturns.status,
      periodStart: vatReturns.periodStart,
      periodEnd: vatReturns.periodEnd,
      dueDate: vatReturns.dueDate,
      payableTax: vatReturns.box14PayableTax,
      ftaReferenceNumber: vatReturns.ftaReferenceNumber,
      vatGroupId: vatReturns.vatGroupId,
    })
    .from(vatReturns)
    .where(and(eq(vatReturns.companyId, companyId), activeVatReturnFilter))
    .orderBy(desc(vatReturns.periodEnd))
    .limit(1)) as Array<{
    id: string;
    status: string;
    periodStart: Date;
    periodEnd: Date;
    dueDate: Date;
    payableTax: number;
    ftaReferenceNumber: string | null;
    vatGroupId: string | null;
  }>;

  // Period as UAE calendar days: the return's own period, else the first of the month three
  // months back to today.
  const today = uaeToday(now);
  const periodFrom = vat ? calendarDateKey(vat.periodStart) : addMonths(monthStart(today), -3);
  const periodTo = vat ? calendarDateKey(vat.periodEnd) : today;
  // Instants bounding the evidence row counts (not VAT figures).
  const periodStart = vat?.periodStart ?? uaeDayStart(periodFrom);
  const periodEnd = vat?.periodEnd ?? now;

  // Output, input and net VAT come only from the VAT 201 engine (boxes 12, 13, 14 in fils), for
  // this company alone (includeGroup: false; a VAT group's aggregate belongs to the group's
  // return). Without allowIncomplete the engine refuses a period with blocking issues
  // (EMIRATE_MISSING, NO_EXCHANGE_RATE) with a DomainError 422: that is "incomplete or not
  // available" and never a partial figure. Other errors propagate. The engine has no
  // per-document "represented" figure, so evidence counts stay row counts.
  let engineVat: { output: number; input: number; net: number } | null = null;
  let engineIssueCode: string | null = null;
  try {
    const computed = await computeVat201({
      companyId,
      from: periodFrom,
      to: periodTo,
      includeGroup: false,
    });
    engineVat = {
      output: outputVatFils(computed),
      input: inputVatFils(computed),
      net: computed.boxesFils.box14PayableTax,
    };
  } catch (err) {
    if (err instanceof DomainError && err.httpStatus === 422) {
      engineIssueCode = err.code || "UNKNOWN";
    } else {
      logger.error({ companyId, err }, "audit pack VAT engine failed");
      throw err;
    }
  }
  // Two decimals always; a refund (negative net) is "-1,234.50", the sign ahead of the digits.
  const aedFigure = (fils: number) =>
    `${fils < 0 ? "-" : ""}${Math.abs(Number(fromFils(fils))).toLocaleString("en-AE", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`;

  const [salesEvidence, receiptEvidence, documentEvidence, archivedReturn, unresolvedAnomalies] =
    await Promise.all([
      db
        .select({ cnt: count() })
        .from(invoices)
        .where(
          and(
            eq(invoices.companyId, companyId),
            gte(invoices.date, periodStart),
            lte(invoices.date, periodEnd)
          )
        ),
      db
        .select({ cnt: count() })
        .from(receipts)
        .where(
          and(
            eq(receipts.companyId, companyId),
            gte(receipts.createdAt, periodStart),
            lte(receipts.createdAt, periodEnd)
          )
        ),
      db
        .select({
          bankStatements: sql<string>`count(*) filter (where ${documents.category} = 'bank_statement' and ${documents.isArchived} = false)`,
          taxCertificates: sql<string>`count(*) filter (where ${documents.category} = 'tax_certificate' and ${documents.isArchived} = false)`,
          auditReports: sql<string>`count(*) filter (where ${documents.category} = 'audit_report' and ${documents.isArchived} = false)`,
        })
        .from(documents)
        .where(eq(documents.companyId, companyId)),
      db
        .select({ cnt: count() })
        .from(taxReturnArchive)
        .where(
          and(eq(taxReturnArchive.companyId, companyId), eq(taxReturnArchive.returnType, "vat"))
        ),
      db
        .select({ cnt: count() })
        .from(anomalyAlerts)
        .where(and(eq(anomalyAlerts.companyId, companyId), eq(anomalyAlerts.isResolved, false))),
    ]);

  const saleCount = salesEvidence[0]?.cnt ?? 0;
  const receiptCount = receiptEvidence[0]?.cnt ?? 0;
  const bankStatementCount = asNumber(documentEvidence[0]?.bankStatements);
  const taxCertificateCount = asNumber(documentEvidence[0]?.taxCertificates);
  const archiveCount = archivedReturn[0]?.cnt ?? 0;
  const anomalyCount = unresolvedAnomalies[0]?.cnt ?? 0;

  const evidence = [
    {
      label: "VAT return calculation",
      status: !vat ? ("missing" as const) : engineVat ? ("ready" as const) : ("attention" as const),
      count: vat ? 1 : 0,
      detail: !vat
        ? "No VAT return exists for this client"
        : engineVat
          ? `${vat.status} return for ${periodFrom} to ${periodTo}; output VAT AED ${aedFigure(engineVat.output)}, input VAT AED ${aedFigure(engineVat.input)}, net VAT AED ${aedFigure(engineVat.net)} (current books)`
          : `${vat.status} return for ${periodFrom} to ${periodTo}; VAT figures are incomplete or not available (issue ${engineIssueCode})`,
    },
    {
      label: "Sales invoice evidence",
      status: saleCount > 0 && engineVat ? ("ready" as const) : ("attention" as const),
      count: saleCount,
      detail: engineVat
        ? `AED ${aedFigure(engineVat.output)} output VAT for ${periodFrom} to ${periodTo} (current books)`
        : `Output VAT for ${periodFrom} to ${periodTo} is incomplete or not available (issue ${engineIssueCode})`,
    },
    {
      label: "Expense receipt evidence",
      status: receiptCount > 0 && engineVat ? ("ready" as const) : ("attention" as const),
      count: receiptCount,
      detail: engineVat
        ? `AED ${aedFigure(engineVat.input)} input VAT for ${periodFrom} to ${periodTo} (current books)`
        : `Input VAT for ${periodFrom} to ${periodTo} is incomplete or not available (issue ${engineIssueCode})`,
    },
    {
      label: "Bank statement support",
      status: bankStatementCount > 0 ? ("ready" as const) : ("missing" as const),
      count: bankStatementCount,
      detail: "Bank statement documents in the client vault",
    },
    {
      label: "TRN/tax certificate",
      status: company.trn || taxCertificateCount > 0 ? ("ready" as const) : ("missing" as const),
      count: taxCertificateCount,
      detail: company.trn ? `TRN ${company.trn}` : "No TRN or tax certificate evidence found",
    },
    {
      label: "Filed-return archive",
      status: archiveCount > 0 ? ("ready" as const) : ("attention" as const),
      count: archiveCount,
      detail: "Historical filed returns available for audit continuity",
    },
    {
      label: "Open anomaly clearance",
      status: anomalyCount === 0 ? ("ready" as const) : ("attention" as const),
      count: anomalyCount,
      detail: "Unresolved anomaly alerts before sign-off",
    },
  ];

  const reviewerNotes = evidence
    .filter((item) => item.status !== "ready")
    .map((item) => `${item.label}: ${item.detail}`);
  // The stored return is a snapshot; flag when today's books give a different net VAT. Skipped
  // for a group return (its stored figure is the group's, the engine figure is this company's)
  // and for a draft (its stored payable has not been computed yet).
  if (
    vat &&
    engineVat &&
    !vat.vatGroupId &&
    vat.status !== "draft" &&
    engineVat.net !== toFils(asNumber(vat.payableTax))
  ) {
    reviewerNotes.push(
      `VAT return calculation: current books give net VAT AED ${aedFigure(engineVat.net)} but the stored return shows AED ${aedFigure(toFils(asNumber(vat.payableTax)))}`
    );
  }

  return {
    company,
    vatReturn: vat
      ? {
          id: vat.id,
          status: vat.status,
          periodStart: vat.periodStart,
          periodEnd: vat.periodEnd,
          dueDate: vat.dueDate,
          payableTax: asNumber(vat.payableTax),
          ftaReferenceNumber: vat.ftaReferenceNumber,
        }
      : null,
    evidence,
    reviewerNotes,
  };
}

export async function buildClientCfoPack(
  companyId: string,
  now: Date = new Date()
): Promise<ClientCfoPack | null> {
  const [company] = (await db
    .select({ id: companies.id, name: companies.name, trn: companies.trnVatNumber })
    .from(companies)
    .where(
      and(
        eq(companies.id, companyId),
        eq(companies.companyType, "client"),
        sql`${companies.deletedAt} IS NULL`
      )
    )
    .limit(1)) as Array<{ id: string; name: string; trn: string | null }>;
  if (!company) return null;

  // The previous UAE calendar month (not server-local time), as UAE-midnight instants.
  const thisMonthIso = monthStart(uaeToday(now));
  const monthStartIso = addMonths(thisMonthIso, -1);
  const start = uaeDayStart(monthStartIso);
  const end = uaeDayStart(thisMonthIso);

  const [revenueMap, expenseMap, arRow, vatRow] = await Promise.all([
    // GL revenue (ex-VAT, net of credit notes, drafts excluded) for the month and receipts,
    // converted to AED with fx.convert. Receipts are taken ex-VAT, the same basis as revenue.
    firmRevenueAed([companyId], { from: monthStartIso, to: monthEnd(monthStartIso) }),
    firmWindowExpensesAed([companyId], { from: start, to: end }),
    firmReceivablesAed([companyId]),
    db
      .select({
        payableTax: vatReturns.box14PayableTax,
        dueDate: vatReturns.dueDate,
        status: vatReturns.status,
        ftaReferenceNumber: vatReturns.ftaReferenceNumber,
      })
      .from(vatReturns)
      // The active return only (a superseded original is not the filing), latest period first;
      // ties (same period, original vs amendment) resolve by the shared version order.
      .where(and(eq(vatReturns.companyId, companyId), activeVatReturnFilter))
      .orderBy(desc(vatReturns.periodEnd), ...vatFilingVersionOrder)
      .limit(1),
  ]);

  // Absent = nothing in the month (0); null = unknown, no rate to AED (never the raw total).
  const revenueEntry = revenueMap.get(companyId);
  const expenseEntry = expenseMap.get(companyId);
  const revenue = revenueEntry === undefined ? 0 : revenueEntry;
  const expenses = expenseEntry === undefined ? 0 : expenseEntry;
  const net = revenue === null || expenses === null ? null : subtractAed(revenue, expenses);
  // Settlement-rule A/R in AED; null when this client's books have no rate to AED.
  const ar = arRow.get(companyId);
  const openAr = ar ? ar.open : 0;
  const overdueAr = ar ? ar.overdue : 0;
  const vatPayable = asNumber(vatRow[0]?.payableTax);

  const narrative = [
    revenue === null
      ? "Revenue for the month cannot be stated in AED: this client has no exchange rate to AED."
      : `Revenue for the month was AED ${revenue.toLocaleString("en-AE")}.`,
    expenses === null
      ? "Expenses for the month cannot be stated in AED: this client has no exchange rate to AED, or has foreign-currency receipts with no rate."
      : net === null
        ? `Expenses were AED ${expenses.toLocaleString("en-AE")}; net cannot be stated because revenue has no exchange rate to AED.`
        : `Expenses were AED ${expenses.toLocaleString("en-AE")}, leaving AED ${net.toLocaleString("en-AE")} net before owner adjustments.`,
    openAr === null || overdueAr === null
      ? "Open receivables cannot be stated in AED: this client has no exchange rate to AED."
      : `Open receivables stand at AED ${openAr.toLocaleString("en-AE")}, with AED ${overdueAr.toLocaleString("en-AE")} overdue.`,
    vatRow[0]
      ? `Latest VAT return is ${vatRow[0].status} with AED ${vatPayable.toLocaleString("en-AE")} payable.`
      : "No VAT return is currently available for this client.",
  ];

  const nextActions = [
    ...(overdueAr === null
      ? ["Prioritize collections on overdue AR (amount unknown: no exchange rate to AED)."]
      : overdueAr > 0
        ? [`Prioritize collections on AED ${overdueAr.toLocaleString("en-AE")} overdue AR.`]
        : []),
    ...(vatRow[0] && !isVatFilingRecorded(vatRow[0].status, vatRow[0].ftaReferenceNumber)
      ? [`Review VAT return due ${vatRow[0].dueDate.toISOString().slice(0, 10)}.`]
      : []),
    ...(revenue === null || expenses === null
      ? ["Add an exchange rate to AED for this client so revenue and expenses can be stated."]
      : []),
    ...(revenue === 0 && expenses === 0
      ? ["Request missing bank statements or source documents for the month."]
      : []),
  ];

  return {
    company,
    period: { start, end },
    metrics: {
      revenue,
      expenses,
      net,
      openAr,
      overdueAr,
      vatPayable,
    },
    narrative,
    nextActions,
  };
}

export async function buildFirmReviewQueue(
  companyIds: string[],
  now: Date = new Date()
): Promise<FirmReviewItem[]> {
  if (companyIds.length === 0) return [];

  type CompanyNameRow = { id: string; name: string };
  const companyRows = (await db
    .select({ id: companies.id, name: companies.name })
    .from(companies)
    .where(
      and(
        inArray(companies.id, companyIds),
        eq(companies.companyType, "client"),
        sql`${companies.deletedAt} IS NULL`
      )
    )) as CompanyNameRow[];
  const companyName = new Map<string, string>(
    companyRows.map((company: CompanyNameRow) => [company.id, company.name])
  );
  // Dubai today through Dubai today + 14 inclusive, by calendar day (exclusive end instant).
  const dueSoonEnd = uaeUpcomingWindowEnd(now, 14);

  type BankReviewRow = {
    id: string;
    companyId: string;
    transactionDate: Date;
    description: string;
    amount: number;
    matchStatus: string;
    matchConfidence: number | null;
  };
  const bankRows = (await db
    .select({
      id: bankTransactions.id,
      companyId: bankTransactions.companyId,
      transactionDate: bankTransactions.transactionDate,
      description: bankTransactions.description,
      amount: bankTransactions.amount,
      matchStatus: bankTransactions.matchStatus,
      matchConfidence: bankTransactions.matchConfidence,
    })
    .from(bankTransactions)
    .where(
      and(inArray(bankTransactions.companyId, companyIds), eq(bankTransactions.isReconciled, false))
    )
    .orderBy(desc(bankTransactions.transactionDate))
    .limit(80)) as BankReviewRow[];

  type ReceiptReviewRow = {
    id: string;
    companyId: string;
    merchant: string | null;
    date: Date | null;
    amount: number | null;
    vatAmount: number | null;
    classifierMethod: string | null;
    createdAt: Date;
  };
  const receiptRows = (await db
    .select({
      id: receipts.id,
      companyId: receipts.companyId,
      merchant: receipts.merchant,
      date: receipts.date,
      amount: receipts.amount,
      vatAmount: receipts.vatAmount,
      classifierMethod: receipts.classifierMethod,
      createdAt: receipts.createdAt,
    })
    .from(receipts)
    .where(and(inArray(receipts.companyId, companyIds), eq(receipts.posted, false)))
    .orderBy(desc(receipts.createdAt))
    .limit(80)) as ReceiptReviewRow[];

  type AnomalyReviewRow = {
    id: string;
    companyId: string;
    severity: string;
    title: string;
    description: string;
    rule: string | null;
    relatedEntityType: string | null;
    relatedEntityId: string | null;
    aiConfidence: number | null;
    createdAt: Date;
  };
  const anomalyRows = (await db
    .select({
      id: anomalyAlerts.id,
      companyId: anomalyAlerts.companyId,
      severity: anomalyAlerts.severity,
      title: anomalyAlerts.title,
      description: anomalyAlerts.description,
      rule: anomalyAlerts.rule,
      relatedEntityType: anomalyAlerts.relatedEntityType,
      relatedEntityId: anomalyAlerts.relatedEntityId,
      aiConfidence: anomalyAlerts.aiConfidence,
      createdAt: anomalyAlerts.createdAt,
    })
    .from(anomalyAlerts)
    .where(and(inArray(anomalyAlerts.companyId, companyIds), eq(anomalyAlerts.isResolved, false)))
    .orderBy(desc(anomalyAlerts.createdAt))
    .limit(80)) as AnomalyReviewRow[];

  type VatReviewRow = {
    id: string;
    companyId: string;
    status: string;
    dueDate: Date;
    periodStart: Date;
    periodEnd: Date;
    payableTax: number;
  };
  const vatRows = (await db
    .select({
      id: vatReturns.id,
      companyId: vatReturns.companyId,
      status: vatReturns.status,
      dueDate: vatReturns.dueDate,
      periodStart: vatReturns.periodStart,
      periodEnd: vatReturns.periodEnd,
      payableTax: vatReturns.box14PayableTax,
    })
    .from(vatReturns)
    .where(
      and(
        inArray(vatReturns.companyId, companyIds),
        vatFilingOutstandingFilter,
        lt(vatReturns.dueDate, dueSoonEnd)
      )
    )
    .orderBy(vatReturns.dueDate)
    .limit(80)) as VatReviewRow[];

  type DocumentReviewRow = {
    id: string;
    companyId: string;
    documentType: string;
    description: string | null;
    dueDate: Date;
    status: string;
  };
  const documentRows = (await db
    .select({
      id: documentRequirements.id,
      companyId: documentRequirements.companyId,
      documentType: documentRequirements.documentType,
      description: documentRequirements.description,
      dueDate: documentRequirements.dueDate,
      status: documentRequirements.status,
    })
    .from(documentRequirements)
    .where(
      and(
        inArray(documentRequirements.companyId, companyIds),
        inArray(documentRequirements.status, ["pending", "requested", "overdue"]),
        lt(documentRequirements.dueDate, dueSoonEnd)
      )
    )
    .orderBy(documentRequirements.dueDate)
    .limit(80)) as DocumentReviewRow[];

  const trialRows = [...(await ledgerBalanceCheckByCompany(companyIds)).values()];

  const items: FirmReviewItem[] = [];

  for (const row of bankRows) {
    const amount = asNumber(row.amount);
    const suggested = row.matchStatus === "suggested";
    const amountPriority = priorityFromAmount(amount);
    items.push({
      id: `bank:${row.id}`,
      actionKey: `review:bank_match:${row.id}`,
      kind: "bank_match",
      priority: suggested ? amountPriority : amountPriority === "critical" ? "critical" : "medium",
      companyId: row.companyId,
      companyName: companyName.get(row.companyId) ?? "Unknown client",
      entityId: row.id,
      entityType: "bank_transaction",
      title: suggested ? "Confirm suggested bank match" : "Match unreconciled bank transaction",
      explanation: `${row.description} for AED ${Math.abs(amount).toLocaleString("en-AE")} is not reconciled.`,
      suggestedAction: suggested
        ? "Confirm the suggested match or correct the counterparty before close."
        : "Match to an invoice, receipt, journal entry, or create a transfer.",
      confidence: row.matchConfidence ?? (suggested ? 0.72 : 0.4),
      amountAed: Math.abs(amount),
      dueDate: null,
      href: `/firm/clients/${row.companyId}`,
    });
  }

  for (const row of receiptRows) {
    const amount = asNumber(row.amount) + asNumber(row.vatAmount);
    items.push({
      id: `receipt:${row.id}`,
      actionKey: `review:receipt_posting:${row.id}`,
      kind: "receipt_posting",
      priority: priorityFromAmount(amount),
      companyId: row.companyId,
      companyName: companyName.get(row.companyId) ?? "Unknown client",
      entityId: row.id,
      entityType: "receipt",
      title: "Review unposted receipt",
      explanation: `${row.merchant ?? "Receipt"} has not posted to GL or VAT evidence yet.`,
      suggestedAction: row.classifierMethod
        ? "Approve the suggested expense account or correct it before posting."
        : "Classify the receipt, confirm VAT treatment, then post.",
      confidence: row.classifierMethod ? 0.68 : 0.35,
      amountAed: amount,
      dueDate: row.date,
      href: `/firm/clients/${row.companyId}`,
    });
  }

  for (const row of anomalyRows) {
    const priority: Priority =
      row.severity === "critical" ? "critical" : row.severity === "high" ? "high" : "medium";
    items.push({
      id: `anomaly:${row.id}`,
      actionKey: `review:anomaly:${row.id}`,
      kind: "anomaly",
      priority,
      companyId: row.companyId,
      companyName: companyName.get(row.companyId) ?? "Unknown client",
      entityId: row.relatedEntityId ?? row.id,
      entityType: row.relatedEntityType ?? "anomaly",
      title: row.title,
      explanation: row.description,
      rule: row.rule ?? null,
      message: describeAnomalyText(row.description),
      suggestedAction: "Review the source transaction and resolve or document the exception.",
      confidence: row.aiConfidence ?? 0.55,
      amountAed: 0,
      dueDate: null,
      href: `/firm/clients/${row.companyId}`,
    });
  }

  for (const row of vatRows) {
    const dueIn = daysUntil(row.dueDate, now);
    const priority: Priority =
      dueIn !== null && dueIn < 0 ? "critical" : dueIn !== null && dueIn <= 7 ? "high" : "medium";
    items.push({
      id: `vat:${row.id}`,
      actionKey: `review:vat:${row.id}`,
      kind: "vat_review",
      priority,
      companyId: row.companyId,
      companyName: companyName.get(row.companyId) ?? "Unknown client",
      entityId: row.id,
      entityType: "vat_return",
      title: "Review VAT return before deadline",
      explanation: `VAT return is ${row.status}; due ${row.dueDate.toISOString().slice(0, 10)}.`,
      suggestedAction: "Open the audit pack, clear missing evidence, and submit or mark filed.",
      confidence: 0.95,
      amountAed: asNumber(row.payableTax),
      dueDate: row.dueDate,
      href: `/firm/value-ops?client=${row.companyId}`,
    });
  }

  for (const row of documentRows) {
    const overdue = row.status === "overdue" || isDueDayPast(row.dueDate, now);
    items.push({
      id: `document:${row.id}`,
      actionKey: `review:document_request:${row.id}`,
      kind: "document_request",
      priority: overdue ? "high" : "medium",
      companyId: row.companyId,
      companyName: companyName.get(row.companyId) ?? "Unknown client",
      entityId: row.id,
      entityType: "document_requirement",
      title: `Request ${row.documentType.replace(/_/g, " ")}`,
      explanation: row.description ?? `Required document is ${row.status}.`,
      suggestedAction:
        "Send a WhatsApp document request and attach the received file to the client vault.",
      confidence: 0.9,
      amountAed: 0,
      dueDate: row.dueDate,
      href: `/firm/comms`,
    });
  }

  for (const row of trialRows) {
    const discrepancy = aed(row.differenceFils);
    if (discrepancy <= 0.01) continue;
    items.push({
      id: `trial:${row.companyId}`,
      actionKey: `review:trial_balance:${row.companyId}`,
      kind: "trial_balance",
      priority: "critical",
      companyId: row.companyId,
      companyName: companyName.get(row.companyId) ?? "Unknown client",
      entityId: row.companyId,
      entityType: "trial_balance",
      title: "Trial balance discrepancy",
      explanation: `Posted journals are out of balance by AED ${discrepancy.toLocaleString("en-AE")}.`,
      suggestedAction:
        "Inspect recent posted journals and reverse or correct the unbalanced entry before close.",
      confidence: 1,
      amountAed: discrepancy,
      dueDate: row.lastJournalAt,
      href: `/firm/clients/${row.companyId}`,
    });
  }

  return items
    .sort((a, b) => {
      const rankDelta = priorityRank(b.priority) - priorityRank(a.priority);
      if (rankDelta !== 0) return rankDelta;
      const confidenceDelta = b.confidence - a.confidence;
      if (Math.abs(confidenceDelta) > 0.01) return confidenceDelta;
      return b.amountAed - a.amountAed;
    })
    .slice(0, 200);
}

// One shared implementation (server/utils/date.ts); re-exported for existing importers.
export { daysUntil };
