// Balance sheet "as of" date model. A balance sheet is a point-in-time snapshot, so its
// header filter offers as-of presets (not period presets) and the query carries `?asOf=`.
// All arithmetic is on YYYY-MM-DD strings (UTC calendar maths), never the browser's local date;
// "today" is the UAE business day from `uaeToday()`.
import { uaeToday } from "@shared/uae-date";

export type BalanceSheetAsOfPresetId =
  | "today"
  | "end-of-last-month"
  | "end-of-last-quarter"
  | "end-of-last-year";

export const BALANCE_SHEET_AS_OF_PRESET_IDS: readonly BalanceSheetAsOfPresetId[] = [
  "today",
  "end-of-last-month",
  "end-of-last-quarter",
  "end-of-last-year",
];

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

function iso(year: number, month: number, day: number): string {
  return new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10);
}

/** Valid calendar day in YYYY-MM-DD form, else null. */
export function parseAsOfDate(value: string | null | undefined): string | null {
  const m = value ? ISO_DAY.exec(value) : null;
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return iso(y, mo, d) === value ? value : null;
}

/** The as-of date for a preset, relative to the UAE business day `today`. */
export function balanceSheetAsOfForPreset(
  id: BalanceSheetAsOfPresetId,
  today: string = uaeToday()
): string {
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  switch (id) {
    case "today":
      return today;
    case "end-of-last-month":
      return iso(y, m, 0);
    case "end-of-last-quarter":
      return iso(y, Math.floor((m - 1) / 3) * 3 + 1, 0);
    case "end-of-last-year":
      return iso(y, 1, 0);
  }
}

/** The preset a date equals, if any (for highlighting the active choice). */
export function matchBalanceSheetAsOfPreset(
  asOf: string,
  today: string = uaeToday()
): BalanceSheetAsOfPresetId | null {
  return (
    BALANCE_SHEET_AS_OF_PRESET_IDS.find((id) => balanceSheetAsOfForPreset(id, today) === asOf) ??
    null
  );
}

/** Effective as-of date: the chosen day (default today), never later than the UAE day. */
export function effectiveBalanceSheetAsOf(
  chosen: string | null | undefined,
  today: string = uaeToday()
): string {
  const valid = parseAsOfDate(chosen);
  return valid && valid <= today ? valid : today;
}

/**
 * Query string for the balance sheet endpoint. No startDate is sent, so the server reports
 * current-year earnings from the fiscal year start to the as-of date; `prior_year_end` adds
 * the comparison column.
 */
export function balanceSheetAsOfParams(asOf: string): string {
  return `?asOf=${asOf}&compareTo=prior_year_end`;
}

// One merge of current and prior-year-end lines, shared by the tab and the exports.
export {
  mergeBalanceSheetRows,
  priorSectionLines,
  type BalanceSheetLine,
  type BalanceSheetMergedRow,
} from "@/lib/balance-sheet-comparison";

/**
 * The single as-of date of the balance sheet in the workspace report pack. The user's chosen
 * as-of date wins; otherwise the pack period's end, never later than the UAE day (today when
 * the period has no end). The pack's other sheets keep the period.
 */
export function workspacePackBalanceSheetAsOf(
  chosen: string | null | undefined,
  periodEnd: string | null | undefined,
  today: string = uaeToday()
): string {
  if (parseAsOfDate(chosen)) return effectiveBalanceSheetAsOf(chosen, today);
  return effectiveBalanceSheetAsOf(periodEnd, today);
}
