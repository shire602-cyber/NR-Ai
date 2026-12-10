import type { DashboardModel } from "./useCustomerDashboardModel";

/**
 * A company with nothing recorded yet: no posted figures, no invoices and no journal entries.
 * Decided only after the data has loaded, so a slow request never flashes the empty page.
 */
export function isEmptyCompany(m: DashboardModel): boolean {
  const { stats, statsLoading, recentInvoices, invoicesLoading, journalEntries } = m;
  if (statsLoading || invoicesLoading || !stats || !recentInvoices || !journalEntries) return false;
  return (
    recentInvoices.length === 0 &&
    journalEntries.length === 0 &&
    stats.revenue === 0 &&
    stats.expenses === 0 &&
    stats.cashPosition === 0 &&
    stats.outstanding === 0 &&
    stats.outstandingPayables === 0
  );
}

/**
 * True only when stats have loaded and the company has recorded activity (invoices, journal
 * entries, or any non-zero core figure). Unknown, loading or failed loads return false so
 * Getting started stays open rather than collapsing on missing data.
 */
export function hasCompanyActivity(m: DashboardModel): boolean {
  const { stats, statsLoading, statsError, recentInvoices, journalEntries } = m;
  if (statsLoading || statsError || !stats) return false;
  return (
    (recentInvoices?.length ?? 0) > 0 ||
    (journalEntries?.length ?? 0) > 0 ||
    (stats.revenue ?? 0) !== 0 ||
    (stats.expenses ?? 0) !== 0 ||
    (stats.cashPosition ?? 0) !== 0 ||
    (stats.outstanding ?? 0) !== 0 ||
    (stats.outstandingPayables ?? 0) !== 0
  );
}
