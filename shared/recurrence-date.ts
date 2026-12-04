/** Pure calendar-date helpers for recurring schedules (UTC midnight, `YYYY-MM-DD` strings). */

export function addDaysIso(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** Next run date; month-based steps clamp to the month end (31 Jan -> 28/29 Feb). */
export function advanceRunDate(iso: string, frequency: string): string | null {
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
  target.setUTCDate(Math.min(d, dim));
  return target.toISOString().slice(0, 10);
}
