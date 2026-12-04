/**
 * T-243: which months the scheduled depreciation job may charge for one asset.
 * Months are counted as `year * 12 + (month - 1)` so a window is plain integer arithmetic.
 */
/** At most this many months are charged per asset in one catch-up (the last ended month included). */
export const CATCH_UP_MAX_MONTHS = 12;

export function monthIndex(year: number, month: number): number {
  return year * 12 + (month - 1);
}

export function monthFromIndex(idx: number): { year: number; month: number } {
  return { year: Math.floor(idx / 12), month: (idx % 12) + 1 };
}

export interface AssetWindowInput {
  /** Dubai month of fixed_assets.created_at. */
  createdIdx: number;
  purchaseIdx: number;
  /** The last month that has fully ended. */
  lastEndedIdx: number;
}

/**
 * The first month the job may ever charge for an asset (its window floor): the later of the Dubai
 * creation month and the purchase month, never past the last ended month (a new asset still gets
 * that month), and never more than CATCH_UP_MAX_MONTHS months back (so never before
 * lastEnded - 11). It does not depend on which months already have a schedule row: the months
 * still owed are re-derived from depreciation_schedules on every run (`dueMonths`), so a month
 * skipped because its period was locked stays owed after later months were posted.
 */
export function assetWindowStart(w: AssetWindowInput): number {
  const first = Math.min(Math.max(w.createdIdx, w.purchaseIdx), w.lastEndedIdx);
  return Math.max(first, w.purchaseIdx, w.lastEndedIdx - (CATCH_UP_MAX_MONTHS - 1));
}

/** Months in [start, lastEndedIdx] that have no depreciation_schedules row, oldest first. */
export function dueMonths(
  start: number,
  lastEndedIdx: number,
  scheduled: Iterable<number>
): number[] {
  const have = new Set(scheduled);
  const out: number[] = [];
  for (let i = start; i <= lastEndedIdx; i++) if (!have.has(i)) out.push(i);
  return out;
}
