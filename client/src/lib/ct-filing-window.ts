import { dayAfter } from "@/lib/vat-filing-stage";

/**
 * T-290: when a corporate tax return can be recorded as filed. Mirrors the server guard (T-288):
 * `to: "filed"` is refused while the period has not ended (the UAE calendar date of the period
 * end must be strictly before today), and an explicit filing date must fall after the period end.
 * `periodEnd` is the stored period end (a midnight-UTC timestamp or `YYYY-MM-DD`); `today` is the
 * UAE day key from `uaeToday()`.
 */
export function ctFilingWindow(
  periodEnd: string,
  today: string
): { canFile: boolean; earliest: string } {
  const earliest = dayAfter(periodEnd);
  return { canFile: earliest <= today, earliest };
}
