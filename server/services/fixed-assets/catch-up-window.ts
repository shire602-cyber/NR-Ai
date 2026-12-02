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
  /** The asset's latest depreciation_schedules month, or null when it has none. */
  lastScheduleIdx: number | null;
  /** Dubai month of fixed_assets.created_at. */
  createdIdx: number;
  purchaseIdx: number;
  /** The last month that has fully ended. */
  lastEndedIdx: number;
}

/**
 * The first month to charge. After a schedule row: the next month. With none: the later of the
 * Dubai creation month and the purchase month, but never past the last ended month (a new asset
 * still gets that month, as the single-month job always did). Never more than
 * CATCH_UP_MAX_MONTHS months (so never before lastEnded - 11).
 */
export function assetWindowStart(w: AssetWindowInput): number {
  const first =
    w.lastScheduleIdx !== null
      ? w.lastScheduleIdx + 1
      : Math.min(Math.max(w.createdIdx, w.purchaseIdx), w.lastEndedIdx);
  return Math.max(first, w.purchaseIdx, w.lastEndedIdx - (CATCH_UP_MAX_MONTHS - 1));
}
