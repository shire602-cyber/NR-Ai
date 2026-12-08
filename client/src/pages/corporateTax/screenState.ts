/** Pure state helpers for the Corporate Tax screen (empty / error / draft handling). */

import type { FetchStatus, QueryStatus } from "@tanstack/react-query";

export type ReturnsListState = "loading" | "paused" | "error" | "empty" | "ready" | "idle";

interface QuerySnapshot {
  status: QueryStatus;
  data: readonly unknown[] | undefined;
}

/**
 * "initial": the load failed and there is nothing to show. "refresh": a later fetch failed but
 * the last successful response (an empty array included) is still cached.
 */
export function loadFailure(q: QuerySnapshot): "initial" | "refresh" | null {
  if (q.status !== "error") return null;
  return q.data === undefined ? "initial" : "refresh";
}

export function returnsListState(
  q: QuerySnapshot & { fetchStatus: FetchStatus }
): ReturnsListState {
  if (q.data?.length) return "ready";
  if (q.fetchStatus === "paused") return "paused";
  // A failed refresh of an empty list is not a confirmed empty list: only the warning shows.
  if (q.status === "error") return loadFailure(q) === "initial" ? "error" : "idle";
  if (q.status === "success" && q.data?.length === 0) return "empty";
  return q.fetchStatus === "fetching" ? "loading" : "idle";
}

/**
 * A calculation that processed no journal entries (and no manual workpaper figures were
 * entered) is an empty period, not a genuine nil return.
 */
export function isEmptyCalculation(
  calculation: { journalEntriesProcessed: number } | null,
  hasManualWorkpaper: boolean
): boolean {
  return !!calculation && calculation.journalEntriesProcessed === 0 && !hasManualWorkpaper;
}

interface Totals {
  totalRevenue: number;
  totalExpenses: number;
}

/**
 * The POST body for "Save as Draft", or null when there is nothing that may be saved. Ledger
 * figures come only from `calculation` (which the caller ties to the selected period); typed
 * workpaper rows (`manual`) can be saved without a calculation.
 */
export function buildDraftBody<R extends { amount: number; notes?: string }>(input: {
  periodStart: string;
  periodEnd: string;
  calculation: Totals | null;
  manual: Totals | null;
  deductions: number;
  rows: readonly R[];
  notes: string;
  /** Small Business Relief election chosen on the ledger preview (T-566). */
  sbrElected?: boolean;
}) {
  const figures = input.manual ?? input.calculation;
  if (!figures || !input.periodStart || !input.periodEnd) return null;
  // R08-09: the server computes taxable income, rate and liability. Without typed rows the
  // totals are left out so the server pulls the books itself (booksOverrides) and the
  // add-backs, exempt income and interest limitation reach the saved return (T-565).
  return {
    taxPeriodStart: input.periodStart,
    taxPeriodEnd: input.periodEnd,
    ...(input.manual
      ? { totalRevenue: input.manual.totalRevenue, totalExpenses: input.manual.totalExpenses }
      : {}),
    totalDeductions: input.deductions,
    ...(!input.manual && input.sbrElected !== undefined
      ? { smallBusinessReliefElected: input.sbrElected }
      : {}),
    workpaper: {
      source: input.manual ? ("manual_workpaper" as const) : ("journal_calculation" as const),
      rows: input.rows.filter((row) => row.amount > 0 || row.notes?.trim()),
    },
    ...(input.notes ? { notes: input.notes } : {}),
  };
}

/** Server preview fields (GET /corporate-tax/calculate) the screen renders. */
export interface ServerCtFigures {
  periodStart: string;
  periodEnd: string;
  totalRevenue: number;
  totalExpenses: number;
  totalDeductions: number;
  totalAddBacks?: number;
  taxableIncome: number;
  exemptionThreshold: number;
  taxableAmount: number;
  taxRate: number;
  taxPayable: number;
  journalEntriesProcessed: number;
  smallBusinessRelief?: { eligible: boolean; elected: boolean; applied: boolean };
}

export interface ScreenFigures extends ServerCtFigures {
  grossProfit: number;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * The figures the screen shows. Ledger path (no typed workpaper rows): the server's computation,
 * including any typed deduction it was asked for, is passed through untouched; nothing is
 * computed here. Only the manual workpaper path is arithmetic done in the client.
 */
export function deriveScreenFigures(input: {
  calculation: ServerCtFigures | null;
  manual: { totalRevenue: number; totalExpenses: number } | null;
  deductions: number;
  periodStart: string;
  periodEnd: string;
  defaults: { exemptionThreshold: number; taxRate: number };
}): ScreenFigures | null {
  const { calculation, manual, deductions } = input;
  if (!manual) {
    if (!calculation) return null;
    return {
      ...calculation,
      grossProfit: r2(calculation.totalRevenue - calculation.totalExpenses),
    };
  }
  const { totalRevenue, totalExpenses } = manual;
  const exemptionThreshold = calculation?.exemptionThreshold ?? input.defaults.exemptionThreshold;
  // The preview reports rate 0 when Small Business Relief is applied, but typed workpaper rows
  // are saved at the statutory rate (the election is not carried for them), so never inherit it.
  const taxRate = calculation?.smallBusinessRelief?.applied
    ? input.defaults.taxRate
    : (calculation?.taxRate ?? input.defaults.taxRate);
  const taxableIncome = totalRevenue - totalExpenses - deductions;
  const taxableAmount = Math.max(0, taxableIncome - exemptionThreshold);
  return {
    periodStart: calculation?.periodStart ?? new Date(input.periodStart).toISOString(),
    periodEnd: calculation?.periodEnd ?? new Date(input.periodEnd).toISOString(),
    totalRevenue,
    totalExpenses,
    grossProfit: totalRevenue - totalExpenses,
    totalDeductions: deductions,
    totalAddBacks: 0,
    taxableIncome,
    exemptionThreshold,
    taxableAmount,
    taxRate,
    taxPayable: Math.round(taxableAmount * taxRate * 100) / 100,
    journalEntriesProcessed: calculation?.journalEntriesProcessed ?? 0,
  };
}

/** Largest deduction the preview accepts (the server validates the same bound). */
export const CT_MAX_DEDUCTION = 1e12;

/** A typed deduction as a settled value: finite, 0..CT_MAX_DEDUCTION, at most 2 decimals. */
export function clampDeduction(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.round(Math.min(raw, CT_MAX_DEDUCTION) * 100) / 100;
}
