/** Pure calendar-date helpers for recurring schedules (UTC midnight, `YYYY-MM-DD` strings). */

export function addDaysIso(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/**
 * Next run date; month-based steps clamp to the month end (31 Jan -> 28/29 Feb).
 *
 * `anchorDay` (journal templates, T-453) only undoes a month-end clamp: when `iso` is the last day
 * of its month and `anchorDay` is greater than its day (a 31st schedule that was clamped to 28 Feb
 * or 30 Apr), the step targets `anchorDay` (clamped to the target month), so the schedule returns
 * to 31 Mar / 31 May. In every other case the day of `iso` is used, exactly as without an anchor,
 * so a date the user moved (e.g. to the 15th) is never pulled back to the old anchor.
 */
export function advanceRunDate(
  iso: string,
  frequency: string,
  opts: { anchorDay?: number } = {}
): string | null {
  const [y, m, d] = iso.split("-").map(Number);
  const months =
    frequency === "monthly"
      ? 1
      : frequency === "quarterly"
        ? 3
        : frequency === "semiannual"
          ? 6
          : frequency === "yearly"
            ? 12
            : 0;
  if (frequency === "weekly") return addDaysIso(iso, 7);
  if (!months) return null;
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const dim = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  const srcDim = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const anchor = opts.anchorDay;
  const day = anchor !== undefined && d === srcDim && anchor > d ? anchor : d;
  target.setUTCDate(Math.min(day, dim));
  return target.toISOString().slice(0, 10);
}
