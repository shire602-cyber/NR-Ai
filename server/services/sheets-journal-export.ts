/**
 * T-209: bounded read of a company's journal for the Google Sheets export.
 *
 * The Sheets write needs the whole row set in one call, so the read is capped instead of
 * unbounded: entries are fetched by keyset (date desc, id desc, the order the export has always
 * used) one page at a time with only that page's lines, and the export stops with a 422
 * (`SHEETS_EXPORT_TOO_LARGE`) once the line count passes `maxLines`. Memory is therefore bounded
 * by the cap plus one page, never by the size of the ledger. The company scope is unchanged
 * (`getJournalEntriesByCompanyId` filters on `companyId`); closing entries stay included, as before.
 */
import { AppError } from "../errors";
import { storage } from "../storage";
import type { JournalEntry, JournalLine } from "../../shared/schema";

export const SHEETS_JOURNAL_PAGE_SIZE = 1000;
export const SHEETS_JOURNAL_MAX_LINES = 50_000;
export const SHEETS_EXPORT_TOO_LARGE = "SHEETS_EXPORT_TOO_LARGE";

export interface JournalExportData {
  entries: JournalEntry[];
  linesByEntryId: Map<string, JournalLine[]>;
}

export async function loadJournalForSheetsExport(
  companyId: string,
  opts: { pageSize?: number; maxLines?: number } = {}
): Promise<JournalExportData> {
  const pageSize = opts.pageSize ?? SHEETS_JOURNAL_PAGE_SIZE;
  const maxLines = opts.maxLines ?? SHEETS_JOURNAL_MAX_LINES;
  const entries: JournalEntry[] = [];
  const linesByEntryId = new Map<string, JournalLine[]>();
  let lineCount = 0;
  let before: { date: Date; id: string } | undefined;

  for (;;) {
    const page = await storage.getJournalEntriesByCompanyId(companyId, {
      limit: pageSize,
      before,
    });
    if (page.length === 0) break;
    const lines = await storage.getJournalLinesByEntryIds(page.map((e) => e.id));
    lineCount += lines.length;
    if (lineCount > maxLines) {
      throw new AppError({
        statusCode: 422,
        code: SHEETS_EXPORT_TOO_LARGE,
        message: `The journal has more than ${maxLines} lines; use the Excel export instead.`,
        details: { maxLines },
      });
    }
    for (const line of lines) {
      const list = linesByEntryId.get(line.entryId) ?? [];
      list.push(line);
      linesByEntryId.set(line.entryId, list);
    }
    entries.push(...page);
    if (page.length < pageSize) break;
    const last = page[page.length - 1];
    before = { date: last.date, id: last.id };
  }
  return { entries, linesByEntryId };
}
