/**
 * VAT Return Autopilot — Phase 3.
 *
 * Auto-calculates UAE FTA VAT 201 returns from existing accounting data:
 *   • Output VAT (sales) from invoices
 *   • Input VAT (purchases) from receipts and journal entries
 *   • Period detection from company VAT filing frequency
 *   • Reconciliation against journal entries to flag discrepancies
 *   • Manual adjustments with audit trail
 *
 * The bulk of the file is intentionally written as pure functions that take
 * primitive inputs (dates, numbers) so they can be unit-tested without a DB.
 * The DB-touching `calculateVatReturn` and `listPeriodsForCompany` orchestrate
 * those pure helpers using `pool.query` (matching the rest of the codebase).
 */

import { randomUUID } from "node:crypto";
import { lineNetAmount, lineVatAmount } from "../../shared/document-totals";
import { db, pool } from "../db";
import { and, desc, inArray, sql } from "drizzle-orm";
import { vatReturns } from "../../shared/schema";
import { UAE_VAT_RATE } from "../constants";
import { DomainError } from "../errors";
import { uaeToday } from "../../shared/uae-date";
import { addDaysIso, periodContaining } from "../tax/vat-periods";
import { resolveNrClientVatPeriodStartMonth } from "./firm-clients.service";
import { nrTableEligibleSqlText } from "./firm/nr-table-eligibility";
import { loadDismissedVatPeriods } from "./compliance-obligations.service";
import { isFiledReturnStatus, loadVatApplicability, periodApplies } from "./vat-applicability";
import { computeVat201, type VatComputation } from "../tax/vat-engine";
import { DERIVED_BOX_KEYS, EMIRATE_BOX_PREFIX, type Vat201Key } from "../tax/vat-boxes";
import type { VatReconciliation } from "../tax/vat-reconciliation";
import { assertCompanyTrn } from "../tax/vat-returns.service";
import {
  activeVatReturnFilter,
  effectiveVatFilingStatus,
  vatFilingVersionOrder,
} from "../tax/vat-filing-filter";
import { EMIRATES } from "../../shared/validators/primitives";
import type { QueryResultRow } from "pg";

// ─── Types ────────────────────────────────────────────────────────────────────

export type VatFrequency = "monthly" | "quarterly";
export type VatPeriodStatus = "draft" | "ready" | "submitted" | "accepted";
type VatPeriodDisplayStatus = "draft" | "ready" | "filed" | "paid";

export interface VatPeriod {
  start: Date;
  end: Date;
  dueDate: Date;
  frequency: VatFrequency;
}

export interface DeadlineStatus {
  daysUntilDue: number; // negative = overdue
  level: "ok" | "warning" | "critical" | "overdue";
  isOverdue: boolean;
}

export interface VatBoxBreakdown {
  // Output VAT side
  standardRatedSales: number;
  standardRatedVat: number;
  zeroRatedSales: number;
  exemptSales: number;
  reverseChargeAmount: number;
  reverseChargeVat: number;
  totalOutputVat: number;
  // Input VAT side
  totalExpenses: number;
  inputVatGross: number; // before partial-exemption apportionment
  inputVatRecoverable: number; // after apportionment
  inputVatIrrecoverable: number;
  reverseChargeVatRecoverable: number;
  totalInputVat: number;
  // Net
  netVatPayable: number;
}

export interface ReconciliationResult {
  outputVatLedger: number;
  outputVatCalculated: number;
  outputVatDelta: number;
  inputVatLedger: number;
  inputVatCalculated: number;
  inputVatDelta: number;
  hasDiscrepancy: boolean;
  toleranceAed: number;
}

export interface VatAutopilotCalculation {
  companyId: string;
  period: VatPeriod;
  boxes: VatBoxBreakdown;
  reconciliation: ReconciliationResult;
  /** Full VAT-to-GL reconciliation by source from the VAT engine (R12-08b). */
  ledgerReconciliation: VatReconciliation;
  engineVersion: string;
  /** Every VAT 201 box (incl. 2, 6, 7 and adjustment columns) from the engine, AED. */
  fullBoxes: Record<string, number>;
  invoicesProcessed: number;
  receiptsProcessed: number;
  partialExemption: {
    exemptSupplyRatio: number;
    recoverableRatio: number;
  };
  /** Boxes object suitable for spreading into a VAT 201 form preview */
  vat201: Vat201BoxValues;
}

export interface Vat201BoxValues {
  // Standard-rated sales by the emirate of each supply (W4-E, R07-02)
  box1aAbuDhabiAmount: number;
  box1aAbuDhabiVat: number;
  box1bDubaiAmount: number;
  box1bDubaiVat: number;
  box1cSharjahAmount: number;
  box1cSharjahVat: number;
  box1dAjmanAmount: number;
  box1dAjmanVat: number;
  box1eUmmAlQuwainAmount: number;
  box1eUmmAlQuwainVat: number;
  box1fRasAlKhaimahAmount: number;
  box1fRasAlKhaimahVat: number;
  box1gFujairahAmount: number;
  box1gFujairahVat: number;
  box3ReverseChargeAmount: number;
  box3ReverseChargeVat: number;
  box4ZeroRatedAmount: number;
  box5ExemptAmount: number;
  box8TotalAmount: number;
  box8TotalVat: number;
  box9ExpensesAmount: number;
  box9ExpensesVat: number;
  box10ReverseChargeAmount: number;
  box10ReverseChargeVat: number;
  box11TotalAmount: number;
  box11TotalVat: number;
  box12TotalDueTax: number;
  box13RecoverableTax: number;
  box14PayableTax: number;
}

export interface VatPeriodSummary {
  id: string | null;
  companyId: string;
  periodStart: string; // ISO date
  periodEnd: string;
  dueDate: string;
  frequency: VatFrequency;
  status: VatPeriodDisplayStatus;
  outputVat: number;
  inputVat: number;
  netVatPayable: number;
  calculatedAt: string | null;
  deadline: DeadlineStatus;
  /** E3 (J3-r3): the period's VAT return on the Returns tab (the lifecycle's one source). */
  lifecycle: ReturnLifecycle | null;
  /** T-789: id of the filed return that contains this period (it has no return of its own). */
  coveredByReturnId: string | null;
  /** T-1001: the user marked this period "filed elsewhere" on the compliance calendar. */
  dismissedAsFiledElsewhere: boolean;
}

export interface DueDateView {
  companyId: string;
  companyName: string;
  trnVatNumber: string | null;
  periodEnd: Date;
  dueDate: Date;
  status: VatPeriodDisplayStatus;
  daysUntilDue: number;
  level: DeadlineStatus["level"];
  lifecycle: ReturnLifecycle | null;
}

/**
 * E3 (J3-r3): where a period's VAT return stands, read from `vat_returns` (record filing, record
 * payment). The Periods tab, the deadlines card and the compliance calendar all take the filed /
 * paid state from here, so a quarter filed on the Returns tab is never shown as overdue.
 */
export interface ReturnLifecycle {
  returnId: string;
  /** vat_returns.status: draft | pending_review | ready | submitted | filed | amended. */
  returnStatus: string;
  /** draft / ready (still to file), filed (filed, unpaid), paid (filed and settled). */
  stage: "draft" | "ready" | "filed" | "paid";
  filed: boolean;
  paymentDate: string | null;
  outputVat: number;
  inputVat: number;
  netVatPayable: number;
}

/**
 * Lifecycle map key of a period: its calendar start and end dates ("YYYY-MM-DD|YYYY-MM-DD").
 * Start and end both count, so a company that changed frequency can hold a monthly March return and
 * a quarterly Q1 return with the same end date without one standing in for the other.
 */
export function lifecycleKey(start: Date | string, end: Date | string): string {
  return `${new Date(start).toISOString().slice(0, 10)}|${new Date(end).toISOString().slice(0, 10)}`;
}

/** The calendar end date inside a `lifecycleKey`. */
const lifecycleKeyEnd = (key: string) => key.slice(key.indexOf("|") + 1);

/** Period (`lifecycleKey`: start and end dates) -> the period's return, per company. */
export async function loadReturnLifecycle(
  companyIds: string[]
): Promise<Map<string, Map<string, ReturnLifecycle>>> {
  const out = new Map<string, Map<string, ReturnLifecycle>>();
  if (companyIds.length === 0) return out;
  // period_end is stored as the period's last instant in UTC (vat-returns.service toEndTs), so
  // the calendar date is its UTC date part (as in compliance-obligations.service).
  const periodStart = sql<string>`${vatReturns.periodStart}::date::text`;
  const periodEnd = sql<string>`${vatReturns.periodEnd}::date::text`;
  const rows = await db
    .selectDistinctOn([vatReturns.companyId, periodStart, periodEnd], {
      id: vatReturns.id,
      companyId: vatReturns.companyId,
      periodStart,
      periodEnd,
      status: effectiveVatFilingStatus,
      paymentStatus: vatReturns.paymentStatus,
      reference: vatReturns.ftaReferenceNumber,
      paymentDate: sql<string | null>`${vatReturns.paymentDate}::date::text`,
      outputVat: vatReturns.box12TotalDueTax,
      inputVat: vatReturns.box13RecoverableTax,
      netVat: vatReturns.box14PayableTax,
    })
    .from(vatReturns)
    .where(and(inArray(vatReturns.companyId, companyIds), activeVatReturnFilter))
    .orderBy(vatReturns.companyId, desc(periodEnd), periodStart, ...vatFilingVersionOrder);
  for (const row of rows) {
    const byEnd = out.get(row.companyId) ?? new Map<string, ReturnLifecycle>();
    out.set(row.companyId, byEnd);
    const { status } = row;
    const filed = isFiledReturnStatus(status, row.reference);
    const paid = filed && row.paymentStatus === "paid";
    const entry: ReturnLifecycle = {
      returnId: row.id,
      returnStatus: status,
      stage: paid
        ? "paid"
        : filed
          ? "filed"
          : ["ready", "submitted", "filed", "paid", "accepted"].includes(status)
            ? "ready"
            : "draft",
      filed,
      paymentDate: row.paymentDate,
      outputVat: Number(row.outputVat) || 0,
      inputVat: Number(row.inputVat) || 0,
      netVatPayable: Number(row.netVat) || 0,
    };
    byEnd.set(`${row.periodStart}|${row.periodEnd}`, entry);
  }
  return out;
}

/** A return that is submitted or filed: its figures, not the autopilot snapshot, are the period's. */
export function isReturnFinalised(lifecycle: ReturnLifecycle): boolean {
  return lifecycle.filed || ["submitted", "paid", "accepted"].includes(lifecycle.returnStatus);
}

/** The calendar end date of a period (synthetic periods end on the last UTC instant of the day). */
function periodEndDate(end: Date | string): string {
  return new Date(end).toISOString().slice(0, 10);
}

/**
 * T-789/T-795: containment rule shared by the period list and the due-date view. Returns a function
 * giving the id of the filed return that contains a period (the first of a contiguous run), or
 * null. A period with a return of its own (`lifecycle`) is never "covered".
 */
export function makeCoveringReturnId(returns: Map<string, ReturnLifecycle>) {
  const filedRanges = [...returns.entries()]
    .filter(([, r]) => r.filed)
    .map(([key, r]) => ({
      start: key.slice(0, key.indexOf("|")),
      end: lifecycleKeyEnd(key),
      returnId: r.returnId,
    }))
    .sort((a, b) => a.start.localeCompare(b.start));
  return (
    start: Date | string,
    end: Date | string,
    lifecycle: ReturnLifecycle | null
  ): string | null => {
    if (lifecycle) return null;
    const to = periodEndDate(end);
    let cursor = periodEndDate(start);
    let first: string | null = null;
    while (cursor <= to) {
      const next = filedRanges.find((r) => r.start <= cursor && r.end >= cursor);
      if (!next) return null;
      first ??= next.returnId;
      cursor = addDaysIso(next.end, 1);
    }
    return first;
  };
}

/** Filed periods are not late, whatever the clock says. */
function lifecycleDeadline(dueDate: Date, now: Date, lifecycle: ReturnLifecycle | null) {
  const dl = deadlineStatus(dueDate, now);
  return lifecycle?.filed ? { ...dl, level: "ok" as const, isOverdue: false } : dl;
}

/** The autopilot status shown for a period: the return's lifecycle when there is one. */
function lifecycleStatus(
  stored: VatPeriodStatus | undefined,
  lifecycle: ReturnLifecycle | null
): VatPeriodDisplayStatus {
  if (lifecycle?.filed) return lifecycle.stage === "paid" ? "paid" : "filed";
  if (lifecycle?.stage === "ready" || (stored && stored !== "draft")) return "ready";
  return "draft";
}

// ─── Pure helpers (testable without a DB) ────────────────────────────────────

const FILING_DAYS_AFTER_PERIOD_END = 28;

/**
 * Round to 2 decimals — VAT amounts are always reported to AED cents.
 * Centralised so we don't accumulate floating-point drift across box totals.
 */
export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Compute the FTA-mandated due date for a VAT return.
 * Per FTA Decree-Law No. 8 of 2017, the deadline is the 28th day of the month
 * following the period end. We implement that as periodEnd + 28 days at UTC
 * midnight to stay timezone-agnostic.
 */
export function computeDueDate(periodEnd: Date): Date {
  const due = new Date(
    Date.UTC(periodEnd.getUTCFullYear(), periodEnd.getUTCMonth(), periodEnd.getUTCDate())
  );
  due.setUTCDate(due.getUTCDate() + FILING_DAYS_AFTER_PERIOD_END);
  return due;
}

/**
 * Detect the VAT period that contains the Dubai day of `referenceDate` for a company filing on
 * `frequency`. `periodStartMonth` is the calendar month (1-12) that the registrant's stagger
 * begins on (the already-resolved NR group month): FTA assigns each registrant a stagger so Q1
 * may run Jan-Mar, Feb-Apr, or Mar-May.
 *
 * The day is the UAE day (`uaeToday`), the same day the firm dashboard and the filing route use,
 * so from 00:00 to 03:59 Dubai on the first day of a period the new period is already current.
 * The grid is the server's own (`periodContaining`); nothing here re-implements period maths.
 * `start` is the first instant of the first day (UTC midnight of the date), `end` the last
 * instant (23:59:59.999) of the last day, so `inv.date <= end` includes the last day.
 */
export function detectPeriod(
  frequency: VatFrequency,
  periodStartMonth: number,
  referenceDate: Date = new Date()
): VatPeriod {
  const { from, to } = periodContaining(uaeToday(referenceDate), frequency, periodStartMonth);
  const start = new Date(`${from}T00:00:00.000Z`);
  const end = new Date(`${to}T23:59:59.999Z`);
  return { start, end, dueDate: computeDueDate(end), frequency };
}

/**
 * Detect the VAT return that is currently fileable: the period before the one containing the
 * Dubai day (the open period is never returned). In June 2026, for a Mar/Jun/Sep/Dec Group 3
 * filer, this returns the Mar-May return due on 28 Jun 2026.
 */
export function detectFilingPeriod(
  frequency: VatFrequency,
  periodStartMonth: number,
  referenceDate: Date = new Date()
): VatPeriod {
  const open = detectPeriod(frequency, periodStartMonth, referenceDate);
  return detectPeriod(frequency, periodStartMonth, dayBefore(open.start));
}

/** A reference instant inside the Dubai day before `start` (midday UTC is 16:00 Dubai). */
function dayBefore(start: Date): Date {
  return new Date(start.getTime() - 12 * 3_600_000);
}

/** A reference instant inside the first Dubai day of the period starting at `start`. */
function firstDayOf(start: Date): Date {
  return new Date(start.getTime() + 12 * 3_600_000);
}

/**
 * Enumerate the N most recent VAT periods ending on or before `referenceDate`
 * (inclusive). Used to populate the periods list — we don't store every past
 * period in the DB, just generate them on demand and overlay any saved status.
 */
export function listRecentPeriods(
  frequency: VatFrequency,
  periodStartMonth: number,
  count: number,
  referenceDate: Date = new Date()
): VatPeriod[] {
  const periods: VatPeriod[] = [];
  let cursor = referenceDate;
  for (let i = 0; i < count; i++) {
    const period = detectFilingPeriod(frequency, periodStartMonth, cursor);
    periods.push(period);
    // Step into this period: the filing period of a day inside it is the one just before it.
    cursor = firstDayOf(period.start);
  }
  return periods;
}

/**
 * Convert a due-date into a deadline status flag for the UI:
 *   • overdue:  past the due date
 *   • critical: 3 days or fewer remaining
 *   • warning:  4-7 days remaining
 *   • ok:       more than 7 days remaining
 */
export function deadlineStatus(dueDate: Date, now: Date = new Date()): DeadlineStatus {
  const ms = dueDate.getTime() - now.getTime();
  const daysUntilDue = Math.ceil(ms / (24 * 60 * 60 * 1000));
  let level: DeadlineStatus["level"];
  if (daysUntilDue < 0) level = "overdue";
  else if (daysUntilDue <= 3) level = "critical";
  else if (daysUntilDue <= 7) level = "warning";
  else level = "ok";
  return { daysUntilDue, level, isOverdue: daysUntilDue < 0 };
}

/**
 * Convert a foreign-currency amount to AED using a stored exchange rate.
 * The convention across the codebase is `rate` = AED-per-1-foreign-unit, so
 * AED = amount * rate.
 */
export function convertToAed(amount: number, rate: number): number {
  if (!Number.isFinite(amount) || !Number.isFinite(rate) || rate <= 0) {
    return 0;
  }
  return round2(amount * rate);
}

interface InvoiceLineForVat {
  quantity: number;
  unitPrice: number;
  vatRate: number | null;
  vatSupplyType?: "standard_rated" | "zero_rated" | "exempt" | "out_of_scope" | null;
}

/**
 * Aggregate invoice lines into the FTA supply-type buckets used by the VAT 201
 * form. Pure — accepts already-fetched line data.
 *
 * `out_of_scope` supplies (e.g. supplies made outside the UAE, transactions
 * between designated-zone entities) are excluded from all VAT 201 boxes per
 * FTA rules — they're tracked separately so callers can verify the count but
 * never roll into Box 1/4/5.
 */
export function aggregateInvoiceLines(lines: InvoiceLineForVat[]): {
  standardRatedAmount: number;
  standardRatedVat: number;
  zeroRatedAmount: number;
  exemptAmount: number;
  outOfScopeAmount: number;
} {
  let standardRatedAmount = 0;
  let standardRatedVat = 0;
  let zeroRatedAmount = 0;
  let exemptAmount = 0;
  let outOfScopeAmount = 0;
  for (const line of lines) {
    // F01: same line-level rounding as the issued document totals.
    const lineAmount = lineNetAmount(line);
    const rate = line.vatRate ?? UAE_VAT_RATE;
    const supply = line.vatSupplyType || "standard_rated";
    // Explicit supply type wins over rate-based inference. An exempt supply
    // with rate 0 must land in the exempt bucket, not zero-rated — they map
    // to different boxes on the FTA 201 form.
    if (supply === "out_of_scope") {
      outOfScopeAmount += lineAmount;
    } else if (supply === "exempt") {
      exemptAmount += lineAmount;
    } else if (supply === "zero_rated" || rate === 0) {
      zeroRatedAmount += lineAmount;
    } else {
      standardRatedAmount += lineAmount;
      standardRatedVat += lineVatAmount(line, rate);
    }
  }
  return {
    standardRatedAmount: round2(standardRatedAmount),
    standardRatedVat: round2(standardRatedVat),
    zeroRatedAmount: round2(zeroRatedAmount),
    exemptAmount: round2(exemptAmount),
    outOfScopeAmount: round2(outOfScopeAmount),
  };
}

/**
 * Apply FTA Article 55 partial-exemption apportionment to an input VAT figure.
 * `exemptRatio` is the fraction of supplies that are exempt (0..1). Returns a
 * pair of {recoverable, irrecoverable} that sum to the input.
 */
export function applyPartialExemption(
  inputVatGross: number,
  exemptRatio: number
): {
  recoverable: number;
  irrecoverable: number;
  recoverableRatio: number;
} {
  const clampedExempt = Math.min(1, Math.max(0, exemptRatio));
  const recoverableRatio = 1 - clampedExempt;
  const recoverable = round2(inputVatGross * recoverableRatio);
  const irrecoverable = round2(inputVatGross - recoverable);
  return { recoverable, irrecoverable, recoverableRatio };
}

/**
 * Cross-check calculated VAT against ledger balances. The ledger is the source
 * of truth: if calculated output VAT differs from the credit balance on output
 * VAT accounts (or input VAT differs from the debit balance on input VAT
 * accounts) we flag a discrepancy so the user can investigate before filing.
 *
 * Tolerance defaults to 0.01 AED to absorb rounding-only differences.
 */
export function reconcile(
  calculated: { outputVat: number; inputVat: number },
  ledger: { outputVat: number; inputVat: number },
  toleranceAed = 0.01
): ReconciliationResult {
  const outputVatDelta = round2(calculated.outputVat - ledger.outputVat);
  const inputVatDelta = round2(calculated.inputVat - ledger.inputVat);
  return {
    outputVatLedger: round2(ledger.outputVat),
    outputVatCalculated: round2(calculated.outputVat),
    outputVatDelta,
    inputVatLedger: round2(ledger.inputVat),
    inputVatCalculated: round2(calculated.inputVat),
    inputVatDelta,
    hasDiscrepancy:
      Math.abs(outputVatDelta) > toleranceAed || Math.abs(inputVatDelta) > toleranceAed,
    toleranceAed,
  };
}

/** A manual adjustment saved on an open period (audit trail; not applied to any figure here). */
export interface SavedAdjustment {
  id: string;
  box: keyof Vat201BoxValues;
  amount: number;
  reason: string;
  userId: string;
  createdAt: string;
}

/**
 * Allow-list of valid VAT 201 box keys. Used both by the routes layer (to
 * validate user-supplied adjustments target an actual box). A strict list
 * also rejects inherited Object.prototype keys (`__proto__`, `constructor`,
 * `toString`...) that would pass a naive `box in obj` check.
 */
export const VAT201_BOX_KEYS: ReadonlyArray<keyof Vat201BoxValues> = [
  "box1aAbuDhabiAmount",
  "box1aAbuDhabiVat",
  "box1bDubaiAmount",
  "box1bDubaiVat",
  "box1cSharjahAmount",
  "box1cSharjahVat",
  "box1dAjmanAmount",
  "box1dAjmanVat",
  "box1eUmmAlQuwainAmount",
  "box1eUmmAlQuwainVat",
  "box1fRasAlKhaimahAmount",
  "box1fRasAlKhaimahVat",
  "box1gFujairahAmount",
  "box1gFujairahVat",
  "box3ReverseChargeAmount",
  "box3ReverseChargeVat",
  "box4ZeroRatedAmount",
  "box5ExemptAmount",
  "box8TotalAmount",
  "box8TotalVat",
  "box9ExpensesAmount",
  "box9ExpensesVat",
  "box10ReverseChargeAmount",
  "box10ReverseChargeVat",
  "box11TotalAmount",
  "box11TotalVat",
  "box12TotalDueTax",
  "box13RecoverableTax",
  "box14PayableTax",
];

const VAT201_BOX_KEY_SET: ReadonlySet<string> = new Set(VAT201_BOX_KEYS);

export function isValidVat201BoxKey(value: unknown): value is keyof Vat201BoxValues {
  return typeof value === "string" && VAT201_BOX_KEY_SET.has(value);
}

/**
 * Autopilot adjustment notes may only target input boxes. Derived boxes (totals, Box 12-14) are
 * computed from the input boxes, so a note against them could never mean anything.
 */
export function isAdjustableVat201BoxKey(value: unknown): value is keyof Vat201BoxValues {
  return isValidVat201BoxKey(value) && !DERIVED_BOX_KEYS.has(value);
}

// ─── DB orchestration ────────────────────────────────────────────────────────

interface CompanyVatConfig {
  id: string;
  emirate: string;
  trnVatNumber: string | null;
  vatFilingFrequency: string | null; // 'Monthly' | 'Quarterly' | 'Annually'
  vatPeriodStartMonth: number;
  vatAutoCalculate: boolean;
  exemptSupplyRatio: number;
}

async function loadCompanyConfig(companyId: string): Promise<CompanyVatConfig | null> {
  const res = await pool.query(
    // H1: emirate is returned as stored. It must NOT be coalesced to 'dubai' —
    // Box 1a–1g attributes supplies by emirate, and guessing misfiles every
    // non-Dubai company. Callers surface the unset case to the user.
    `SELECT id, name, company_type, emirate, trn_vat_number,
            vat_filing_frequency,
            COALESCE(vat_period_start_month, 1) AS vat_period_start_month,
            COALESCE(vat_auto_calculate, true) AS vat_auto_calculate,
            COALESCE(exempt_supply_ratio, 0) AS exempt_supply_ratio,
            ${nrTableEligibleSqlText("companies.id")} AS nr_table_eligible
     FROM companies
     WHERE id = $1`,
    [companyId]
  );
  if (res.rows.length === 0) return null;
  const r = res.rows[0] as Record<string, unknown>;
  return {
    id: String(r.id),
    emirate: r.emirate == null ? "" : String(r.emirate),
    trnVatNumber: (r.trn_vat_number as string | null) ?? null,
    vatFilingFrequency: (r.vat_filing_frequency as string | null) ?? null,
    vatPeriodStartMonth: resolveNrClientVatPeriodStartMonth(
      String(r.name),
      Number(r.vat_period_start_month) || 1,
      (r.company_type as string | null) ?? null,
      r.nr_table_eligible === true
    ),
    vatAutoCalculate: Boolean(r.vat_auto_calculate),
    exemptSupplyRatio: Number(r.exempt_supply_ratio) || 0,
  };
}

export function frequencyFromCompany(value: string | null | undefined): VatFrequency {
  return String(value || "").toLowerCase() === "monthly" ? "monthly" : "quarterly";
}

function periodKey(start: string | Date, end: string | Date): string {
  return `${new Date(start).toISOString()}::${new Date(end).toISOString()}`;
}

/**
 * Calculate the VAT 201 return for a company over the given period.
 * If no period is supplied, detect the current one from company config.
 *
 * Throws if the company is not found or has no TRN.
 */
export async function calculateVatReturn(
  companyId: string,
  period?: VatPeriod,
  now: Date = new Date()
): Promise<VatAutopilotCalculation> {
  const company = await loadCompanyConfig(companyId);
  if (!company) {
    throw new Error(`Company ${companyId} not found`);
  }
  if (!company.trnVatNumber) {
    throw new Error("Company must have a TRN/VAT number to calculate a VAT return");
  }
  assertCompanyTrn(company.trnVatNumber);

  const frequency = frequencyFromCompany(company.vatFilingFrequency);
  const resolvedPeriod = period ?? detectFilingPeriod(frequency, company.vatPeriodStartMonth, now);
  // R07-03: the one VAT engine. Box 1 is split by each supply's emirate (R07-02).
  const c = await computeVat201({
    companyId,
    from: resolvedPeriod.start.toISOString().slice(0, 10),
    to: resolvedPeriod.end.toISOString().slice(0, 10),
  });
  return autopilotViewOf(c, resolvedPeriod);
}

/** Autopilot response shape from an engine computation (pure). */
export function autopilotViewOf(c: VatComputation, period: VatPeriod): VatAutopilotCalculation {
  const b = c.boxes;
  const sum = (suffix: string) =>
    round2(EMIRATES.reduce((s, e) => s + b[`${EMIRATE_BOX_PREFIX[e]}${suffix}` as Vat201Key], 0));
  const boxes: VatBoxBreakdown = {
    standardRatedSales: sum("Amount"),
    standardRatedVat: sum("Vat"),
    zeroRatedSales: b.box4ZeroRatedAmount,
    exemptSales: b.box5ExemptAmount,
    reverseChargeAmount: round2(b.box3ReverseChargeAmount + b.box6ImportsAmount),
    reverseChargeVat: round2(b.box3ReverseChargeVat + b.box6ImportsVat),
    totalOutputVat: b.box12TotalDueTax,
    totalExpenses: b.box9ExpensesAmount,
    inputVatGross: round2(c.partialExemption.grossInputVatFils / 100),
    inputVatRecoverable: b.box9ExpensesVat,
    inputVatIrrecoverable: round2(c.partialExemption.apportionedFils / 100),
    reverseChargeVatRecoverable: b.box10ReverseChargeVat,
    totalInputVat: b.box13RecoverableTax,
    netVatPayable: b.box14PayableTax,
  };
  const r = c.reconciliation;
  const reconciliation: ReconciliationResult = {
    outputVatLedger: r.ledgerOutputVatFils / 100,
    outputVatCalculated: r.returnOutputVatFils / 100,
    outputVatDelta: r.unexplainedOutputFils / 100,
    inputVatLedger: r.ledgerInputVatFils / 100,
    inputVatCalculated: r.returnInputVatFils / 100,
    inputVatDelta: r.unexplainedInputFils / 100,
    hasDiscrepancy: r.hasUnexplainedDifference,
    toleranceAed: 0,
  };
  const vat201 = Object.fromEntries(
    VAT201_BOX_KEYS.map((k) => [k, (b as Record<string, number>)[k] ?? 0])
  ) as unknown as Vat201BoxValues;
  return {
    companyId: c.companyId,
    period,
    boxes,
    reconciliation,
    ledgerReconciliation: r,
    engineVersion: c.engineVersion,
    fullBoxes: { ...b },
    invoicesProcessed: c.counts.invoices + c.counts.creditNotes + c.counts.debitNotes,
    receiptsProcessed: c.counts.receipts,
    partialExemption: {
      exemptSupplyRatio: c.partialExemption.exemptSupplyRatio,
      recoverableRatio: c.partialExemption.recoverableRatio,
    },
    vat201,
  };
}

/**
 * Persist the latest auto-calculated snapshot to vat_return_periods so the
 * dashboard can show last-calculated totals without re-running aggregation.
 * Upserts on (company_id, period_start, period_end).
 *
 * A period that is already submitted/accepted, or whose return is submitted, filed, paid,
 * accepted or amended, keeps its stored figures and snapshot (T-620): the conflict update is
 * skipped and `saved` is false, so every caller leaves a filed period untouched.
 */
export async function upsertCalculatedPeriod(
  calc: VatAutopilotCalculation
): Promise<{ periodId: string | null; saved: boolean }> {
  // A period is frozen when a return for the same company, start date and end date is submitted,
  // filed, paid, accepted or amended (a monthly period ending on a filed quarterly return's end
  // date is a different period).
  const res = await pool.query(
    `INSERT INTO vat_return_periods
       (company_id, period_start, period_end, due_date, frequency,
        output_vat, input_vat, net_vat_payable, reconciliation_snapshot, calculated_at, updated_at)
     SELECT $1::uuid, $2::timestamp, $3::timestamp, $4::timestamp, $5::text,
            $6::numeric, $7::numeric, $8::numeric, $9::jsonb, now(), now()
      WHERE NOT EXISTS (
        SELECT 1 FROM vat_returns r
         WHERE r.company_id = $1::uuid
           AND r.period_start::date = $2::timestamp::date
           AND r.period_end::date = $3::timestamp::date
           AND r.status IN ('submitted', 'filed', 'paid', 'accepted', 'amended')
      )
     ON CONFLICT (company_id, period_start, period_end)
     DO UPDATE SET output_vat = EXCLUDED.output_vat,
                   input_vat = EXCLUDED.input_vat,
                   net_vat_payable = EXCLUDED.net_vat_payable,
                   reconciliation_snapshot = EXCLUDED.reconciliation_snapshot,
                   calculated_at = now(),
                   updated_at = now()
     WHERE vat_return_periods.status NOT IN ('submitted', 'accepted')
       AND NOT EXISTS (
         SELECT 1 FROM vat_returns r
          WHERE r.company_id = vat_return_periods.company_id
            AND r.period_start::date = vat_return_periods.period_start::date
            AND r.period_end::date = vat_return_periods.period_end::date
            AND r.status IN ('submitted', 'filed', 'paid', 'accepted', 'amended')
       )
     RETURNING id`,
    [
      calc.companyId,
      calc.period.start,
      calc.period.end,
      calc.period.dueDate,
      calc.period.frequency,
      calc.boxes.totalOutputVat,
      calc.boxes.totalInputVat,
      calc.boxes.netVatPayable,
      JSON.stringify(calc.ledgerReconciliation ?? null),
    ]
  );
  if (res.rows[0]) return { periodId: String(res.rows[0].id), saved: true };
  const existing = await pool.query(
    `SELECT id FROM vat_return_periods
      WHERE company_id = $1 AND period_start = $2 AND period_end = $3`,
    [calc.companyId, calc.period.start, calc.period.end]
  );
  // No row and nothing inserted: the period's return is finalised, so there is no snapshot to keep.
  return { periodId: existing.rows[0] ? String(existing.rows[0].id) : null, saved: false };
}

/**
 * List all VAT periods for a company. Recent periods that haven't been
 * persisted yet are generated synthetically so the UI can show a continuous
 * history even on a brand-new account.
 */
export async function listPeriodsForCompany(
  companyId: string,
  now: Date = new Date(),
  recentCount = 8
): Promise<VatPeriodSummary[]> {
  const company = await loadCompanyConfig(companyId);
  if (!company) return [];
  const frequency = frequencyFromCompany(company.vatFilingFrequency);
  const synthetic = listRecentPeriods(frequency, company.vatPeriodStartMonth, recentCount, now);

  const stored = await pool.query(
    `SELECT id, period_start, period_end, due_date, frequency, status,
            output_vat::numeric AS output_vat,
            input_vat::numeric AS input_vat,
            net_vat_payable::numeric AS net_vat_payable,
            calculated_at
     FROM vat_return_periods
     WHERE company_id = $1
     ORDER BY period_end DESC
     LIMIT $2`,
    [companyId, recentCount * 2]
  );

  interface StoredPeriodRow {
    id: string;
    period_start: string | Date;
    period_end: string | Date;
    due_date: string | Date;
    frequency: string;
    status: string;
    output_vat: string | number;
    input_vat: string | number;
    net_vat_payable: string | number;
    calculated_at: string | Date | null;
  }

  const storedByKey = new Map<string, StoredPeriodRow>();
  for (const row of stored.rows as StoredPeriodRow[]) {
    storedByKey.set(periodKey(row.period_start, row.period_end), row);
  }

  const oldestSyntheticEnd = synthetic.reduce(
    (oldest, period) => Math.min(oldest, period.end.getTime()),
    Number.POSITIVE_INFINITY
  );

  // E1: periods that ended before the VAT registration / books start are not this company's to
  // file (same rule as the dashboard's compliance calendar); a stored return keeps its row.
  const applyFrom = (await loadVatApplicability([companyId])).get(companyId)?.applyFrom ?? null;
  const applicable = synthetic.filter(
    (p) =>
      !applyFrom ||
      periodApplies(p.end.toISOString().slice(0, 10), applyFrom) ||
      storedByKey.has(periodKey(p.start, p.end))
  );

  const returns =
    (await loadReturnLifecycle([companyId])).get(companyId) ?? new Map<string, ReturnLifecycle>();
  const withLifecycle = (
    lifecycle: ReturnLifecycle | null,
    stored: { output: number; input: number; net: number; calculated: boolean }
  ) =>
    // A submitted or filed return carries its own figures; an unfiled one fills in a period the autopilot
    // has not calculated; otherwise the autopilot snapshot.
    lifecycle && (isReturnFinalised(lifecycle) || !stored.calculated)
      ? {
          outputVat: lifecycle.outputVat,
          inputVat: lifecycle.inputVat,
          netVatPayable: lifecycle.netVatPayable,
        }
      : { outputVat: stored.output, inputVat: stored.input, netVatPayable: stored.net };

  // T-789: a month inside an already-filed quarter is never shown overdue. The status stays what
  // the period's own return says: nothing was filed under its own start+end.
  // Covered means containment: the period's start and end lie inside one filed return's range, or
  // inside a contiguous run of filed returns (e.g. three filed months for a quarter). A filed
  // March return does not cover an unfiled January or February.
  const coveringReturnId = makeCoveringReturnId(returns);
  // T-1001: periods the user marked "filed elsewhere" on the compliance calendar (a period with
  // its own return at any stage is not one: the return wins).
  const dismissed =
    (await loadDismissedVatPeriods([companyId])).get(companyId) ?? new Set<string>();
  const isDismissed = (start: string | Date, end: string | Date) =>
    dismissed.has(lifecycleKey(start, end));
  const coveredDeadline = (dueDate: Date): DeadlineStatus => ({
    ...deadlineStatus(dueDate, now),
    level: "ok",
    isOverdue: false,
  });

  const summaries: VatPeriodSummary[] = applicable.map((p) => {
    const key = periodKey(p.start, p.end);
    const row = storedByKey.get(key);
    if (row) storedByKey.delete(key);
    const lifecycle = returns.get(lifecycleKey(p.start, p.end)) ?? null;
    const coveredByReturnId = coveringReturnId(p.start, p.end, lifecycle);
    const dismissedAsFiledElsewhere = !lifecycle && isDismissed(p.start, p.end);
    const covered = !!coveredByReturnId || dismissedAsFiledElsewhere;
    return {
      id: row ? String(row.id) : null,
      companyId,
      periodStart: p.start.toISOString(),
      periodEnd: p.end.toISOString(),
      dueDate: p.dueDate.toISOString(),
      frequency,
      status: lifecycleStatus(row?.status as VatPeriodStatus | undefined, lifecycle),
      ...withLifecycle(lifecycle, {
        output: Number(row?.output_vat) || 0,
        input: Number(row?.input_vat) || 0,
        net: Number(row?.net_vat_payable) || 0,
        calculated: !!row?.calculated_at,
      }),
      calculatedAt: row?.calculated_at ? new Date(row.calculated_at).toISOString() : null,
      deadline: covered ? coveredDeadline(p.dueDate) : lifecycleDeadline(p.dueDate, now, lifecycle),
      lifecycle,
      coveredByReturnId,
      dismissedAsFiledElsewhere,
    };
  });

  // Add any stored periods that didn't match a synthetic slot (older history).
  for (const row of storedByKey.values()) {
    const periodEnd = new Date(row.period_end);
    if (periodEnd.getTime() > now.getTime()) continue;
    if (periodEnd.getTime() > oldestSyntheticEnd) continue;

    const due = new Date(row.due_date);
    const lifecycle = returns.get(lifecycleKey(row.period_start, periodEnd)) ?? null;
    const coveredByReturnId = coveringReturnId(row.period_start, periodEnd, lifecycle);
    const dismissedAsFiledElsewhere = !lifecycle && isDismissed(row.period_start, periodEnd);
    const covered = !!coveredByReturnId || dismissedAsFiledElsewhere;
    summaries.push({
      id: String(row.id),
      companyId,
      periodStart: new Date(row.period_start).toISOString(),
      periodEnd: periodEnd.toISOString(),
      dueDate: due.toISOString(),
      frequency: (row.frequency as VatFrequency) || frequency,
      status: lifecycleStatus(row.status as VatPeriodStatus, lifecycle),
      ...withLifecycle(lifecycle, {
        output: Number(row.output_vat) || 0,
        input: Number(row.input_vat) || 0,
        net: Number(row.net_vat_payable) || 0,
        calculated: !!row.calculated_at,
      }),
      calculatedAt: row.calculated_at ? new Date(row.calculated_at).toISOString() : null,
      deadline: covered ? coveredDeadline(due) : lifecycleDeadline(due, now, lifecycle),
      lifecycle,
      coveredByReturnId,
      dismissedAsFiledElsewhere,
    });
  }

  summaries.sort((a, b) => b.periodEnd.localeCompare(a.periodEnd));
  return summaries;
}

/**
 * Add a manual adjustment to an open period. Adjustments are append-only —
 * they form an audit trail visible in the period record.
 *
 * `companyId` is required and the UPDATE filters on it as a defense-in-depth
 * boundary in case a caller forgets to verify period ownership at the route.
 */
export async function addAdjustment(input: {
  periodId: string;
  companyId: string;
  box: string;
  amount: number;
  reason: string;
  userId: string;
}): Promise<SavedAdjustment> {
  // Reject NaN / Infinity — `typeof NaN === 'number'` so the route-level
  // typeof check isn't sufficient; persisting them corrupts the audit trail.
  if (!Number.isFinite(input.amount)) {
    throw new Error("Adjustment amount must be a finite number");
  }
  if (!isAdjustableVat201BoxKey(input.box)) {
    throw new Error(`Unknown or derived VAT 201 box key: ${input.box}`);
  }
  const adjustment: SavedAdjustment = {
    id: cryptoRandomId(),
    box: input.box,
    amount: round2(input.amount),
    reason: input.reason,
    userId: input.userId,
    createdAt: new Date().toISOString(),
  };
  const res = await pool.query(
    `UPDATE vat_return_periods
     SET adjustments = COALESCE(adjustments, '[]'::jsonb) || $3::jsonb,
         updated_at = now()
     WHERE id = $1
       AND company_id = $2
       AND status IN ('draft','ready')
     RETURNING id`,
    [input.periodId, input.companyId, JSON.stringify(adjustment)]
  );
  if (res.rows.length === 0) {
    throw new Error("Period not found or no longer editable");
  }
  return adjustment;
}

/**
 * Update the lifecycle status of a period. Status transitions are forward-only
 * and may not skip stages:
 *   draft → ready → submitted → accepted
 * Same-status no-ops are allowed (e.g. re-marking submitted to attach an FTA
 * reference number) so the UI doesn't have to special-case them.
 *
 * `companyId` is required so the SQL filter rejects cross-tenant attempts even
 * if the caller forgot to verify ownership at the route.
 */
const STATUS_RANK: Record<VatPeriodStatus, number> = {
  draft: 0,
  ready: 1,
  submitted: 2,
  accepted: 3,
};

export async function updatePeriodStatus(input: {
  periodId: string;
  companyId: string;
  newStatus: VatPeriodStatus;
  userId: string;
  ftaReferenceNumber?: string;
  overrideReason?: string | null;
}): Promise<VatPeriodSummary | null> {
  const cur = await pool.query(
    `SELECT id, company_id, status, period_start, period_end FROM vat_return_periods
     WHERE id = $1 AND company_id = $2`,
    [input.periodId, input.companyId]
  );
  if (cur.rows.length === 0) return null;
  if (input.newStatus === "ready" && cur.rows[0].status === "draft") {
    // R12-03: "ready to submit" is blocked while the return disagrees with the VAT control
    // accounts, unless overridden with a reason (stored and audited by the caller).
    const c = await computeVat201({
      companyId: input.companyId,
      from: new Date(cur.rows[0].period_start).toISOString().slice(0, 10),
      to: new Date(cur.rows[0].period_end).toISOString().slice(0, 10),
      allowIncomplete: true,
    });
    if (c.reconciliation.hasUnexplainedDifference) {
      const reason = input.overrideReason?.trim();
      if (!reason) {
        throw new DomainError(
          "VAT_RECONCILIATION_DIFFERENCE",
          409,
          { unexplained: c.reconciliation.aed },
          "The VAT return does not agree with the VAT control accounts. Resolve it or give an override reason."
        );
      }
      await pool.query(
        `UPDATE vat_return_periods SET reconciliation_override_reason = $3,
                reconciliation_override_by = $4, reconciliation_snapshot = $5::jsonb
          WHERE id = $1 AND company_id = $2`,
        [input.periodId, input.companyId, reason, input.userId, JSON.stringify(c.reconciliation)]
      );
    }
  }
  const currentStatus = cur.rows[0].status as VatPeriodStatus;
  const cur_rank = STATUS_RANK[currentStatus];
  const new_rank = STATUS_RANK[input.newStatus];
  // Forward-only, single-step (or same-status no-op). Reject backwards moves
  // and skips like draft→submitted or ready→accepted.
  if (new_rank < cur_rank || new_rank > cur_rank + 1) {
    throw new Error(`Cannot transition VAT period from '${currentStatus}' to '${input.newStatus}'`);
  }
  const setSubmitted = input.newStatus === "submitted" || input.newStatus === "accepted";
  await pool.query(
    `UPDATE vat_return_periods
     SET status = $2,
         submitted_at = CASE WHEN $3::boolean AND submitted_at IS NULL THEN now() ELSE submitted_at END,
         submitted_by = CASE WHEN $3::boolean AND submitted_by IS NULL THEN $4::uuid ELSE submitted_by END,
         fta_reference_number = COALESCE($5, fta_reference_number),
         updated_at = now()
     WHERE id = $1 AND company_id = $6`,
    [
      input.periodId,
      input.newStatus,
      setSubmitted,
      input.userId,
      input.ftaReferenceNumber ?? null,
      input.companyId,
    ]
  );
  // Return refreshed summary
  const companyId = String(cur.rows[0].company_id);
  const summaries = await listPeriodsForCompany(companyId);
  return summaries.find((s) => s.id === input.periodId) || null;
}

/**
 * Firm-wide due-date view. Returns all upcoming and recently-due VAT periods
 * across the supplied company IDs.
 */
export async function listDueDates(
  companyIds: string[],
  now: Date = new Date()
): Promise<DueDateView[]> {
  if (companyIds.length === 0) return [];
  const companyRes = await pool.query(
    `SELECT id, name, company_type, trn_vat_number,
            COALESCE(vat_filing_frequency, 'Quarterly') AS vat_filing_frequency,
            COALESCE(vat_period_start_month, 1) AS vat_period_start_month,
            ${nrTableEligibleSqlText("companies.id")} AS nr_table_eligible
     FROM companies
     WHERE id = ANY($1::uuid[])`,
    [companyIds]
  );
  const periodRes = await pool.query(
    `SELECT id, company_id, period_start, period_end, due_date, status
     FROM vat_return_periods
     WHERE company_id = ANY($1::uuid[])
       AND status IN ('draft','ready')`,
    [companyIds]
  );
  const storedByCompany = new Map<string, QueryResultRow[]>();
  for (const row of periodRes.rows) {
    const key = String(row.company_id);
    storedByCompany.set(key, [...(storedByCompany.get(key) ?? []), row]);
  }

  const applicability = await loadVatApplicability(companyIds);
  const lifecycle = await loadReturnLifecycle(companyIds);
  const dismissedByCompany = await loadDismissedVatPeriods(companyIds);
  const out: DueDateView[] = [];
  for (const c of companyRes.rows as Array<Record<string, unknown>>) {
    const cid = String(c.id);
    const freq = frequencyFromCompany(String(c.vat_filing_frequency));
    const periodStartMonth = resolveNrClientVatPeriodStartMonth(
      String(c.name),
      Number(c.vat_period_start_month),
      (c.company_type as string | null) ?? null,
      c.nr_table_eligible === true
    );
    const synthetic = listRecentPeriods(freq, periodStartMonth, 8, now);
    const syntheticKeys = new Set(synthetic.map((period) => periodKey(period.start, period.end)));
    // E1: the first return that applies to this company's books. A period that ended before the
    // VAT registration / books start is skipped (it is not late, it was never due here); with
    // none left, the period in progress is the next filing.
    const applyFrom = applicability.get(cid)?.applyFrom ?? null;
    // E3 (J3-r3): the return lifecycle decides what is still to file. A period whose return was
    // filed on the Returns tab is done, and so is any period the filed returns contain.
    const returns = lifecycle.get(cid) ?? new Map<string, ReturnLifecycle>();
    // A period is done when its own start+end return is filed, or the filed returns contain it
    // (T-795: containment, not "ends before the latest filed end", so an unfiled gap stays due).
    // The own-key lookup keeps a filed monthly March return from standing in for Q1's figures.
    const coveringReturnId = makeCoveringReturnId(returns);
    // T-1001: a period the user dismissed as "filed elsewhere" is not still to file, so it is no gap.
    const dismissed = dismissedByCompany.get(cid) ?? new Set<string>();
    // The period's own in-app return, at any stage, wins over the dismissal.
    const stillToFile = (start: Date, end: Date) =>
      !(dismissed.has(lifecycleKey(start, end)) && !returns.has(lifecycleKey(start, end))) &&
      !returns.get(lifecycleKey(start, end))?.filed &&
      !coveringReturnId(start, end, returns.get(lifecycleKey(start, end)) ?? null);
    const anyFiled = [...returns.values()].some((r) => r.filed);
    const lastFiledEnd = [...returns.entries()]
      .filter(([, r]) => r.filed)
      .reduce<string | null>((max, [key]) => {
        const end = lifecycleKeyEnd(key);
        return max && max > end ? max : end;
      }, null);
    const dueCandidates = synthetic.filter(
      (p) =>
        (!applyFrom || periodApplies(p.end.toISOString().slice(0, 10), applyFrom)) &&
        stillToFile(p.start, p.end)
    );
    // A proven gap (still to file, yet ends before the latest filed return) is the oldest overdue
    // item and wins over newer periods; otherwise the newest still-to-file period (newest-first).
    const gapPeriods = dueCandidates.filter(
      (p) => lastFiledEnd && periodEndDate(p.end) <= lastFiledEnd
    );
    const scheduled =
      (gapPeriods.length > 0
        ? gapPeriods.reduce((oldest, p) => (p.end < oldest.end ? p : oldest))
        : dueCandidates[0]) ??
      (applyFrom || anyFiled
        ? detectPeriod(freq, periodStartMonth, now)
        : detectFilingPeriod(freq, periodStartMonth, now));
    let candidate: { periodStart: Date; periodEnd: Date; dueDate: Date; status: VatPeriodStatus } =
      {
        periodStart: scheduled.start,
        periodEnd: scheduled.end,
        dueDate: scheduled.dueDate,
        status: "draft",
      };

    for (const stored of storedByCompany.get(cid) ?? []) {
      const storedPeriodKey = periodKey(stored.period_start ?? scheduled.start, stored.period_end);
      if (!syntheticKeys.has(storedPeriodKey)) continue;
      const storedStart = new Date(stored.period_start ?? scheduled.start);
      if (!stillToFile(storedStart, new Date(stored.period_end))) continue;
      const storedDue = new Date(stored.due_date);
      if (storedDue < candidate.dueDate) {
        candidate = {
          periodStart: storedStart,
          periodEnd: new Date(stored.period_end),
          dueDate: storedDue,
          status: stored.status as VatPeriodStatus,
        };
      }
    }

    const { periodStart, periodEnd, dueDate } = candidate;
    const periodReturn = returns.get(lifecycleKey(periodStart, periodEnd)) ?? null;
    const dl = lifecycleDeadline(dueDate, now, periodReturn);
    out.push({
      companyId: cid,
      companyName: String(c.name),
      trnVatNumber: (c.trn_vat_number as string | null) ?? null,
      periodEnd,
      dueDate,
      status: lifecycleStatus(candidate.status, periodReturn),
      daysUntilDue: dl.daysUntilDue,
      level: dl.level,
      lifecycle: periodReturn,
    });
  }
  out.sort((a, b) => a.dueDate.getTime() - b.dueDate.getTime());
  return out;
}

// ─── helpers ──────────────────────────────────────────────────────────────────

function cryptoRandomId(): string {
  return randomUUID();
}
