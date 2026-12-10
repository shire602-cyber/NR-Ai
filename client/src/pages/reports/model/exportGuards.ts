// Pure guards that stop report exports from shipping incomplete data (T-585).

type LoadError = { error?: unknown } | null | undefined;

export interface PackSources {
  reportLoadErrors: { pl?: LoadError; bs?: LoadError; vat?: LoadError; tb?: LoadError };
  profitLoss: unknown;
  balanceSheet: unknown;
  vatSummary: unknown;
  trialBalance: unknown;
}

/**
 * A report pack bundles P&L, balance sheet, VAT and trial balance. It may only be exported when
 * each of the four sources has loaded without error (still loading means no data yet).
 */
export function packSourcesReady(s: PackSources): boolean {
  const e = s.reportLoadErrors;
  if (e.pl?.error || e.bs?.error || e.vat?.error || e.tb?.error) return false;
  return (
    s.profitLoss != null && s.balanceSheet != null && s.vatSummary != null && s.trialBalance != null
  );
}

/**
 * True while a pack source is still on its way (no data and no error yet). The pack buttons stay
 * disabled meanwhile, so a click is never silently dropped by packSourcesReady (T-708).
 */
export function packSourcesPending(s: PackSources): boolean {
  const e = s.reportLoadErrors;
  if (e.pl?.error || e.bs?.error || e.vat?.error || e.tb?.error) return false;
  return !packSourcesReady(s);
}

/** The client ledger is built from the newest journal page only; block it when older entries exist. */
export function ledgerExportBlocked(activeTab: string, journalHasMore: boolean): boolean {
  return activeTab === "ledger" && journalHasMore;
}

/**
 * The report catalogue landing (workspace tab "reports", no report focused) shows the pack export
 * button (only for users who can see it), so the four pack sources must load there. Without this they stay disabled queries, the
 * sources never arrive and the button is disabled for good (owner-report-pack e2e).
 */
export function packSourcesWantedOnLanding(
  activeReportWorkspaceTab: string,
  hasFocusedReportSelection: boolean,
  packButtonShown: boolean
): boolean {
  return activeReportWorkspaceTab === "reports" && !hasFocusedReportSelection && packButtonShown;
}
