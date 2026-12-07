import { collectInvoiceExportRows } from "./invoice-filters";

type SheetsResult = { success: boolean; spreadsheetUrl?: string; error?: string };

/**
 * Google Sheets export for the Invoices page. Like the Excel path it fetches every page that
 * matches the filters (not just the pages loaded in the list) before building the payload.
 * Returns the exported row count, or null when nothing matched.
 */
export async function exportAllInvoicesToSheets<
  T extends { date?: string | Date | null },
  D,
>(args: {
  fetchPage: (cursor: string | null) => Promise<{ items: T[]; nextCursor: string | null }>;
  range: { from?: Date; to?: Date };
  title: string;
  companyId: string;
  prepare: (rows: T[]) => D;
  exportToSheets: (data: D[], title: string, companyId: string) => Promise<SheetsResult>;
}): Promise<{ count: number; result: SheetsResult } | null> {
  const matching = await collectInvoiceExportRows(args.fetchPage, args.range);
  if (!matching.length) return null;
  const result = await args.exportToSheets([args.prepare(matching)], args.title, args.companyId);
  return { count: matching.length, result };
}
