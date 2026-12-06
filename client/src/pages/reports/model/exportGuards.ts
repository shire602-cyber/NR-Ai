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

/** The client ledger is built from the newest journal page only; block it when older entries exist. */
export function ledgerExportBlocked(activeTab: string, journalHasMore: boolean): boolean {
  return activeTab === "ledger" && journalHasMore;
}
