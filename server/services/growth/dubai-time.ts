// Pure Dubai-time helpers for the growth tasks (C3). Asia/Dubai is a fixed UTC+4 (no DST), the same
// convention as dubaiMonthRange in activation-ledger.ts. The UAE working week is Monday to Friday:
// the weekend is Saturday and Sunday. Public holidays are NOT modelled (known gap).

export const DUBAI_OFFSET_MS = 4 * 3_600_000;
const DAY_MS = 86_400_000;

export interface DubaiParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  /** 0 = Sunday ... 6 = Saturday. */
  weekday: number;
}

export function dubaiParts(at: Date): DubaiParts {
  const local = new Date(at.getTime() + DUBAI_OFFSET_MS);
  return {
    year: local.getUTCFullYear(),
    month: local.getUTCMonth() + 1,
    day: local.getUTCDate(),
    hour: local.getUTCHours(),
    minute: local.getUTCMinutes(),
    weekday: local.getUTCDay(),
  };
}

/** YYYY-MM-DD of the Dubai calendar date. */
export function dubaiDateString(at: Date): string {
  const p = dubaiParts(at);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/** [start, end) of the Dubai calendar day containing `at`, as UTC instants. */
export function dubaiDayRange(at: Date): { start: Date; end: Date } {
  const p = dubaiParts(at);
  const start = new Date(Date.UTC(p.year, p.month - 1, p.day) - DUBAI_OFFSET_MS);
  return { start, end: new Date(start.getTime() + DAY_MS) };
}

/** Saturday or Sunday in Dubai. */
export function isUaeWeekend(at: Date): boolean {
  const wd = dubaiParts(at).weekday;
  return wd === 0 || wd === 6;
}

/**
 * `n` UAE business days after `from`, at the same Dubai wall-clock time. Every elapsed Dubai calendar
 * day that is not Saturday or Sunday counts as one business day. A Friday 15:00 touch is due Monday
 * 15:00; a Saturday 10:00 touch is due Monday 10:00 (the first business day after it).
 */
export function addUaeBusinessDays(from: Date, n: number): Date {
  if (!Number.isInteger(n) || n < 0) throw new Error("n must be a non-negative integer");
  let cursor = from.getTime();
  let counted = 0;
  while (counted < n) {
    cursor += DAY_MS;
    if (!isUaeWeekend(new Date(cursor))) counted += 1;
  }
  return new Date(cursor);
}

/** Fixed-length offsets (valid because Dubai has no DST). */
export function addHours(from: Date, hours: number): Date {
  return new Date(from.getTime() + hours * 3_600_000);
}
export function addDays(from: Date, days: number): Date {
  return new Date(from.getTime() + days * DAY_MS);
}
