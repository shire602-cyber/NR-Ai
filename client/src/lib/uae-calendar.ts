import { uaeToday } from "@shared/uae-date";

const DAY_MS = 86_400_000;

/**
 * Today's Dubai day as a browser-local Date at midnight (`new Date(y, m - 1, d)`). Form
 * defaults hold Date objects that are formatted with the browser-local `format(d, "yyyy-MM-dd")`
 * on submit; building the Date from the Dubai day makes that string the Dubai date whatever the
 * browser's time zone is.
 */
export function uaeTodayAsLocalDate(now: Date = new Date()): Date {
  const [y, m, d] = uaeToday(now).split("-").map(Number);
  return new Date(y, m - 1, d);
}

/**
 * The Dubai day plus `days` calendar days, as a local-calendar Date (document due / expiry /
 * delivery defaults). Calendar arithmetic, not milliseconds, so DST shifts cannot move the day.
 */
export function uaeTodayPlusDays(days: number, now: Date = new Date()): Date {
  const base = uaeTodayAsLocalDate(now);
  return new Date(base.getFullYear(), base.getMonth(), base.getDate() + days);
}

/** Local-calendar `YYYY-MM-DD` of a Date made by `parseCalendarDate` / `uaeTodayAsLocalDate`. */
export function localDayKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Whole calendar days from day key `from` to day key `to` (positive when `to` is later). */
export function calendarDaysBetween(from: string, to: string): number {
  return Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS);
}

/**
 * Days from the Dubai day to a calendar date (negative when the date has passed). `date` is a
 * calendar-day Date (see `parseCalendarDate`); `today` is a Dubai day key.
 */
export function daysUntilUae(date: Date, today: string = uaeToday()): number {
  return calendarDaysBetween(today, localDayKey(date));
}

/** First and last day of the calendar quarter holding the given Dubai day, as local Dates. */
export function uaeQuarterBounds(today: string = uaeToday()): { start: Date; end: Date } {
  const year = Number(today.slice(0, 4));
  const quarterStartMonth = Math.floor((Number(today.slice(5, 7)) - 1) / 3) * 3;
  return {
    start: new Date(year, quarterStartMonth, 1),
    end: new Date(year, quarterStartMonth + 3, 0),
  };
}

/**
 * The VAT tax period holding the given Dubai day, as local Dates (same rule as the server's
 * `periodContaining` in server/tax/vat-periods.ts): a calendar month for monthly filers,
 * otherwise a three-month quarter anchored on the company's `vatPeriodStartMonth` (1-12; a
 * missing or invalid value means 1, the calendar quarters). Annual or unset frequencies fall
 * back to quarterly, as the server does.
 */
export function uaeVatPeriodBounds(
  startMonth: number | null | undefined,
  frequency: string | null | undefined,
  today: string = uaeToday()
): { start: Date; end: Date } {
  const year = Number(today.slice(0, 4));
  const month0 = Number(today.slice(5, 7)) - 1;
  if (String(frequency || "").toLowerCase() === "monthly") {
    return { start: new Date(year, month0, 1), end: new Date(year, month0 + 1, 0) };
  }
  const anchor =
    Number.isInteger(startMonth) && startMonth! >= 1 && startMonth! <= 12 ? startMonth! - 1 : 0;
  const since = (((month0 - anchor) % 12) + 12) % 12;
  const qStart0 = anchor + Math.floor(since / 3) * 3; // may exceed 11: the quarter wraps the year
  const startAbs = qStart0 > month0 ? qStart0 - 12 : qStart0; // relative to `year`
  return {
    start: new Date(year, startAbs, 1),
    end: new Date(year, startAbs + 3, 0),
  };
}
