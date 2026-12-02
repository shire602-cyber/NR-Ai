// Year-end closing entries are excluded from the client-side expense reports (T-225).
// Mirrors CLOSING_ENTRY_SQL / NOT_CLOSING_SQL in server/reporting/ledger-query.ts: an entry is a
// closing entry when its source is year_end_close, closing or period_close, or when it is a
// system entry whose memo starts with "Closing entries for ". Keep the two definitions in step.
export const CLOSING_ENTRY_SOURCES: readonly string[] = [
  "year_end_close",
  "closing",
  "period_close",
];
export const LEGACY_CLOSING_MEMO_PREFIX = "Closing entries for ";

export interface ClosingEntryLike {
  source?: string | null;
  memo?: string | null;
}

export function isClosingEntry(entry: ClosingEntryLike): boolean {
  const source = entry.source ?? "";
  if (CLOSING_ENTRY_SOURCES.includes(source)) return true;
  return source === "system" && (entry.memo ?? "").startsWith(LEGACY_CLOSING_MEMO_PREFIX);
}

/** Drops closing entries; they would net every expense category to about 0 after a year-end close. */
export function excludeClosingEntries<T extends ClosingEntryLike>(entries: readonly T[]): T[] {
  return entries.filter((entry) => !isClosingEntry(entry));
}
