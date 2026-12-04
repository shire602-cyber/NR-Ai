/** Pure calendar-date helpers for recurring schedules (UTC midnight, `YYYY-MM-DD` strings). */

export function addDaysIso(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/**
 * Next run date; month-based steps clamp to the month end (31 Jan -> 28/29 Feb).
 *
 * `monthEndSticky` (journal templates, T-453): when `iso` is the last day of its month, the next run
 * is the last day of the target month, so a month-end schedule is not stuck on the 28th after
 * February. The schedule stores no start date, so a template on the 28th/29th/30th that reaches a
 * month end by clamping is indistinguishable from a month-end one and then follows month ends.
 */
export function advanceRunDate(
  iso: string,
  frequency: string,
  opts: { monthEndSticky?: boolean } = {}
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
  const sourceDim = new Date(Date.UTC(y, m, 0)).getUTCDate();
  target.setUTCDate(opts.monthEndSticky && d === sourceDim ? dim : Math.min(d, dim));
  return target.toISOString().slice(0, 10);
}
