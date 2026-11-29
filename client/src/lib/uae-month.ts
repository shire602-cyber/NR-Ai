import { uaeToday } from "@shared/uae-date";

/**
 * First and last day (YYYY-MM-DD) of the month that contains the given Dubai day. Pure string
 * and UTC math, so the result does not depend on the browser's time zone.
 */
export function uaeMonthBounds(today: string = uaeToday()): { start: string; end: string } {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const ym = today.slice(0, 7);
  return { start: `${ym}-01`, end: `${ym}-${String(lastDay).padStart(2, "0")}` };
}
