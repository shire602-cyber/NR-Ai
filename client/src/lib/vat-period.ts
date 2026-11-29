import { localDayKey, uaeVatPeriodBounds } from "./uae-calendar";

/**
 * X5 (J1 D7): may the VAT return for a period be generated? The server refuses a period that
 * ends after today (PERIOD_IN_FUTURE), so a period ending today or earlier can be generated;
 * a later one is shown as a live preview instead.
 */
export function vatPeriodEnded(periodEnd: string, today: string): boolean {
  return periodEnd <= today;
}

/**
 * The VAT page's default period for a company: its own tax period (stagger and filing
 * frequency) holding the Dubai day, as `YYYY-MM-DD` strings plus local Dates.
 */
export function defaultVatPeriod(
  company:
    | { vatPeriodStartMonth?: number | null; vatFilingFrequency?: string | null }
    | null
    | undefined,
  today?: string
): { start: Date; end: Date; startIso: string; endIso: string } {
  const { start, end } = uaeVatPeriodBounds(
    company?.vatPeriodStartMonth,
    company?.vatFilingFrequency,
    today
  );
  return { start, end, startIso: localDayKey(start), endIso: localDayKey(end) };
}
