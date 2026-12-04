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
  /**
   * Capitalised by a register import with an opening balance: its accumulated depreciation
   * already covers every month before the creation month.
   */
  opening?: boolean;
}

/**
 * The first month ever owed for an asset, independent of the run date (so a month that stays
 * locked never drops out because time passed): the later of the purchase month and the month
 * before the creation month (a purchase made late in a month and entered early in the next still
 * owes the purchase month); for an opening-balance import the creation month itself, because the
 * opening accumulated depreciation covers the months before it.
 *
 * For a non-opening asset the created-at term never passes the last ended month: that floor only
 * stops a catch-up from back-charging months before the asset existed, it never removes the month
 * being run. Real data has created_at no later than the run, so the clamp changes nothing there;
 * it matters when a run is dated before the asset was entered (an explicit period or `today`).
 * An opening import is not clamped: its floor stays the creation month, which is after the last
 * ended month while it is still being created, so nothing is charged before its first month ends.
 */
export function assetFloor(w: AssetWindowInput): number {
  const created = w.opening ? w.createdIdx : Math.min(w.createdIdx - 1, w.lastEndedIdx);
  return Math.max(w.purchaseIdx, created);
}

/**
 * The first month the job charges: the floor, but never more than CATCH_UP_MAX_MONTHS months back
 * (so never before lastEnded - 11). It does not depend on which months already have a schedule
 * row: the months still owed are re-derived from depreciation_schedules on every run
 * (`dueMonths`), so a month skipped because its period was locked stays owed after later months
 * were posted. Owed months older than the cap are counted by the caller (`beyondWindow`).
 */
export function assetWindowStart(w: AssetWindowInput): number {
  return Math.max(assetFloor(w), w.lastEndedIdx - (CATCH_UP_MAX_MONTHS - 1));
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
