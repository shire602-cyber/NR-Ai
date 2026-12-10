import type { DashboardModel } from "./useCustomerDashboardModel";

/**
 * A company with nothing recorded yet: no posted figures, no invoices and no journal entries.
 * Decided only after the data has loaded, so a slow request never flashes the empty page.
 */
export function isEmptyCompany(m: DashboardModel): boolean {
  const { stats, statsLoading, recentInvoices, invoicesLoading, hasJournalEntries } = m;
  if (
    statsLoading ||
    invoicesLoading ||
    !stats ||
    !recentInvoices ||
    hasJournalEntries === undefined
  ) {
    return false;
  }
  return (
    recentInvoices.length === 0 &&
    !hasJournalEntries &&
    stats.revenue === 0 &&
    stats.expenses === 0 &&
    stats.cashPosition === 0 &&
    stats.outstanding === 0 &&
    stats.outstandingPayables === 0
  );
}

export type CompanyActivity = "unknown" | "active" | "none";

/**
 * Tri-state activity: `active` once stats loaded and has invoices, journal entries or any
 * non-zero core figure; `unknown` while stats or invoices are still loading (nothing decided
 * yet); `none` for a loaded company without activity, or a failed stats load.
 */
export function companyActivity(m: DashboardModel): CompanyActivity {
  const { stats, statsLoading, statsError, invoicesLoading, recentInvoices, hasJournalEntries } = m;
  if (stats && !statsLoading && !statsError) {
    const active =
      (recentInvoices?.length ?? 0) > 0 ||
      hasJournalEntries === true ||
      (stats.revenue ?? 0) !== 0 ||
      (stats.expenses ?? 0) !== 0 ||
      (stats.cashPosition ?? 0) !== 0 ||
      (stats.outstanding ?? 0) !== 0 ||
      (stats.outstandingPayables ?? 0) !== 0;
    if (active) return "active";
  }
  return statsLoading || invoicesLoading ? "unknown" : "none";
}

/** True only when the company is known to have recorded activity. */
export function hasCompanyActivity(m: DashboardModel): boolean {
  return companyActivity(m) === "active";
}
