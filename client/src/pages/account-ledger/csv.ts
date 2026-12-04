import { format } from "date-fns";
import { csvCell } from "@shared/csv";
import { parseCalendarDate } from "@/lib/format-date";

export interface LedgerCsvEntry {
  date: Date | string;
  entryNumber: string;
  debit: number;
  credit: number;
  runningBalance: number;
}

export interface LedgerCsvInput<E extends LedgerCsvEntry = LedgerCsvEntry> {
  account: { nameEn: string };
  entries: E[];
  allEntries?: E[];
  openingBalance: number;
  totalDebit: number;
  totalCredit: number;
  closingBalance: number;
}

const COLUMNS = 6;
/** English on purpose: every other CSV/PDF line is English and jsPDF helvetica has no Arabic glyphs. */
export const LEDGER_TRUNCATED_NOTE_EN =
  "Showing the first 50,000 lines; export a shorter period for the full listing";

const BOM = "﻿";

/**
 * Account ledger CSV: every cell goes through the shared csvCell (quoting plus spreadsheet formula
 * guard, S05), rows are padded to one column count, lines end CRLF and the text starts with a UTF-8
 * BOM so Excel reads Arabic.
 */
export function buildAccountLedgerCsv<E extends LedgerCsvEntry>(
  ledger: LedgerCsvInput<E>,
  entryText: (entry: E) => string,
  truncated = false
): string {
  const exportEntries = ledger.allEntries || ledger.entries;
  const headers = ["Date", "Entry #", "Description", "Debit", "Credit", "Balance"];
  const rows: string[][] = exportEntries.map((entry) => [
    format(parseCalendarDate(entry.date), "yyyy-MM-dd"),
    entry.entryNumber,
    entryText(entry),
    entry.debit.toFixed(2),
    entry.credit.toFixed(2),
    entry.runningBalance.toFixed(2),
  ]);

  const lines: string[][] = [
    [`Account Ledger: ${ledger.account.nameEn}`],
    [`Opening Balance: ${ledger.openingBalance.toFixed(2)}`],
    [],
    headers,
    ...rows,
    [],
    [`Total Debit: ${ledger.totalDebit.toFixed(2)}`],
    [`Total Credit: ${ledger.totalCredit.toFixed(2)}`],
    [`Closing Balance: ${ledger.closingBalance.toFixed(2)}`],
    ...(truncated ? [[LEDGER_TRUNCATED_NOTE_EN]] : []),
  ];

  const body = lines
    .map((row) => {
      const cells = row.map((c) => csvCell(c));
      while (cells.length < COLUMNS) cells.push("");
      return cells.join(",");
    })
    .join("\r\n");
  return BOM + body;
}
