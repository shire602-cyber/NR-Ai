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
