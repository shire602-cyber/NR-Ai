import { calendarDateKey, uaeToday } from "@shared/uae-date";

/**
 * Whole calendar days an invoice is past its due date, 0 when not overdue. Both sides are
 * calendar days: the due date as the day it encodes (a `YYYY-MM-DD` string or a day-boundary
 * instant) and today as the Dubai day, so the badge flips at midnight in Dubai rather than at
 * 04:00 (the UTC day).
 */
export function overdueDaysFor(dueDate: string | Date, today: string = uaeToday()): number {
  const dueDay = calendarDateKey(dueDate);
  if (!dueDay) return 0;
  const days = Math.round((Date.parse(today) - Date.parse(dueDay)) / 86_400_000);
  return days > 0 ? days : 0;
}

/** Default (and latest allowed) payment date on the Invoices page: today's Dubai day. */
export function defaultPaymentDate(now: Date = new Date()): string {
  return uaeToday(now);
}
