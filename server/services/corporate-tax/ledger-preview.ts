/**
 * AS1: the corporate-tax ledger preview, shared by GET /corporate-tax/calculate and the
 * Assistant's CT estimate fact, so both always give the same figure. Posted entries only,
 * closing entries excluded (reporting kernel P&L); corporate tax expense itself is not
 * deductible (Art. 33(9)); add-backs and exempt income come from the tagged accounts. Always an
 * estimate: nothing here is a return and nothing is transmitted to EmaraTax.
 */
import {
  sbrAvailableForPeriodEnd,
  type CtBridgeAdjustment,
  type CtComputationResult,
} from "../../../shared/ct-workpaper";
import { profitAndLoss } from "../../reporting";
import { computeCtWithPriorFacts, ledgerAdjustmentsFromBooks } from "./engine";
import { getCtProfile, getPriorCtFacts, readCtBooks } from "./repository";

export interface CtLedgerPreview {
  totalRevenue: number;
  totalExpenses: number;
  ledgerAdjustments: CtBridgeAdjustment[];
  liability: CtComputationResult;
  /** Small Business Relief is still available for a period ending on `to` (MD 73/2023). */
  withinSunset: boolean;
  sbrEligible: boolean;
}

export async function ctLedgerPreview(
  companyId: string,
  from: string,
  to: string,
  deductions = 0
): Promise<CtLedgerPreview> {
  const [pl, books, prior, profile] = await Promise.all([
    profitAndLoss({ companyId, from, to }),
    readCtBooks(companyId, from, to),
    getPriorCtFacts(companyId, from),
    getCtProfile(companyId),
  ]);
  const totalRevenue = Math.max(0, pl.totalIncome);
  const totalExpenses = Math.max(
    0,
    Math.round(
      // T-738: profit before tax. The P&L income-tax section is the provision too (the dashboard
      // and statement pack always excluded it); an account tagged corporate_tax_expense may sit
      // in that section, so take the larger, never both.
      (pl.totalExpenses -
        Math.max(books.tags.corporateTaxExpenseExcluded, pl.incomeTaxExpense ?? 0)) *
        100
    ) / 100
  );
  // C2 (NL4): the same bridge as the return: add-backs and exempt income from the tagged
  // accounts (entertainment 50%, fines, donations, exempt dividends: Arts. 22, 23, 28, 33)
  // and the net interest of the interest-tagged accounts (Art. 30).
  const ledgerAdjustments = ledgerAdjustmentsFromBooks(books);
  // T-601: the same computation as the saved return (prior losses, interest carried forward,
  // the prior-period SBR cap and the QFZP profile), so preview and return never differ.
  const liability = computeCtWithPriorFacts({
    totals: { totalRevenue, totalExpenses },
    totalDeductions: deductions,
    adjustments: ledgerAdjustments,
    ledgerTags: books.tags,
    elections: { smallBusinessReliefElected: false },
    prior,
    profile,
    taxPeriodEnd: to,
  });
  const withinSunset = sbrAvailableForPeriodEnd(to);
  return {
    totalRevenue,
    totalExpenses,
    ledgerAdjustments,
    liability,
    withinSunset,
    // Revenue cap, prior-period cap, sunset and QFZP exclusion all come from the computation.
    sbrEligible: liability.smallBusinessRelief.ineligibleReason === undefined,
  };
}
