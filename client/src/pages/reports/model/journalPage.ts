// The Reports journal read: entries plus whether the server capped the response.
import type { JournalEntryReportRow } from "./reportTypes";

/** The journal endpoint returns at most this many entries per response. */
export const JOURNAL_REPORT_ENTRY_CAP = 1000;

export interface JournalPage {
  entries: JournalEntryReportRow[];
  /** True when the server sent `X-Next-Cursor`: older entries exist beyond this response. */
  hasMore: boolean;
}

export const EMPTY_JOURNAL_ENTRIES: JournalEntryReportRow[] = [];

type ApiRequestFn = (
  method: string,
  url: string,
  data?: unknown,
  extraHeaders?: Record<string, string>,
  options?: { signal?: AbortSignal; onResponseHeaders?: (headers: Headers) => void }
) => Promise<any>;

export async function fetchJournalPage(
  request: ApiRequestFn,
  url: string,
  signal?: AbortSignal
): Promise<JournalPage> {
  let hasMore = false;
  const body = await request("GET", url, undefined, undefined, {
    signal,
    onResponseHeaders: (headers) => {
      hasMore = Boolean(headers.get("X-Next-Cursor"));
    },
  });
  return { entries: Array.isArray(body) ? body : EMPTY_JOURNAL_ENTRIES, hasMore };
}
