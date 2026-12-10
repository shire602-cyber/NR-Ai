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

export type CompanyActivity = "unknown" | "active" | "none";

/**
 * Tri-state activity: `active` once there is any positive evidence (non-zero core figure in stats,
 * invoices, or journal entries), whatever the loading or error state; `unknown` while any source is
 * still loading; `none` when nothing is loading and no activity was found (including failed reads).
 */
export function companyActivity(m: DashboardModel, journalPending = false): CompanyActivity {
  const { stats, statsLoading, invoicesLoading, recentInvoices, journalEntries } = m;
  const active =
    (recentInvoices?.length ?? 0) > 0 ||
    (journalEntries?.length ?? 0) > 0 ||
    (stats?.revenue ?? 0) !== 0 ||
    (stats?.expenses ?? 0) !== 0 ||
    (stats?.cashPosition ?? 0) !== 0 ||
    (stats?.outstanding ?? 0) !== 0 ||
    (stats?.outstandingPayables ?? 0) !== 0;
  if (active) return "active";
  return statsLoading || invoicesLoading || journalPending ? "unknown" : "none";
}
