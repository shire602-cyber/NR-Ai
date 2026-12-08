import { format } from "date-fns";
import { parseCalendarDate } from "@/lib/format-date";
import { LEDGER_TRUNCATED_NOTE_EN, type LedgerCsvEntry, type LedgerCsvInput } from "./csv";

/** Where the Arabic-capable font is served from (Noto Sans Arabic, SIL OFL; client/public/fonts). */
export const ARABIC_FONT_URL = "/fonts/NotoSansArabic-Regular.ttf";
export const ARABIC_FONT_FAMILY = "NotoSansArabic";
const ARABIC_FONT_FILE = "NotoSansArabic-Regular.ttf";

const ARABIC_RE = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/;
/** True when jsPDF's built-in Helvetica cannot draw the text (it has no Arabic glyphs). */
export const hasArabic = (text: string): boolean => ARABIC_RE.test(text);

/** The slice of jsPDF the ledger export uses (the real class satisfies it; tests record calls). */
export interface LedgerPdfDoc {
  internal: { pageSize: { getWidth(): number } };
  setFontSize(size: number): unknown;
  setFillColor(r: number, g: number, b: number): unknown;
  setFont(family: string, style?: string): unknown;
  text(text: string, x: number, y: number): unknown;
  rect(x: number, y: number, w: number, h: number, style?: string): unknown;
  addPage(): unknown;
  addFileToVFS(name: string, base64: string): unknown;
  addFont(file: string, family: string, style: string): unknown;
}

export interface LedgerPdfEntry extends LedgerCsvEntry {
  description?: string | null;
  memo?: string | null;
}

export interface LedgerPdfInput<
  E extends LedgerPdfEntry = LedgerPdfEntry,
> extends LedgerCsvInput<E> {
  truncated?: boolean;
}

/** The text of one entry (the page passes its localized line text, as the CSV does). */
export type LedgerPdfEntryText<E extends LedgerPdfEntry = LedgerPdfEntry> = (entry: E) => string;

/** Entry text as printed, cut to the description column width. */
const columnText = <E extends LedgerPdfEntry>(entryText: LedgerPdfEntryText<E>, entry: E): string =>
  (entryText(entry) || "").slice(0, 40);

/** Whether any text the PDF will print needs the Arabic font (so English ledgers skip the download). */
export function ledgerPdfNeedsArabic<E extends LedgerPdfEntry>(
  ledger: LedgerPdfInput<E>,
  entryText: LedgerPdfEntryText<E>
): boolean {
  if (hasArabic(ledger.account.nameEn)) return true;
  return (ledger.allEntries || ledger.entries).some((e) => hasArabic(columnText(entryText, e)));
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Fetches the font file and returns it as base64 for jsPDF's virtual file system. */
export async function fetchArabicFontBase64(): Promise<string> {
  const res = await fetch(ARABIC_FONT_URL);
  if (!res.ok) throw new Error(`Arabic font unavailable (HTTP ${res.status})`);
  return toBase64(new Uint8Array(await res.arrayBuffer()));
}

export function registerArabicFont(doc: LedgerPdfDoc, fontBase64: string): void {
  doc.addFileToVFS(ARABIC_FONT_FILE, fontBase64);
  doc.addFont(ARABIC_FONT_FILE, ARABIC_FONT_FAMILY, "normal");
}

/**
 * Draws the account ledger. Text that contains Arabic is set in Noto Sans Arabic (jsPDF shapes and
 * orders it itself once an embedded font is active); everything else keeps Helvetica.
 * `fontBase64` is required only when {@link ledgerPdfNeedsArabic} is true.
 */
export function renderAccountLedgerPdf<E extends LedgerPdfEntry>(
  doc: LedgerPdfDoc,
  ledger: LedgerPdfInput<E>,
  entryText: LedgerPdfEntryText<E>,
  opts: { periodLabel: string; generatedAt: Date; fontBase64?: string | null }
): void {
  if (opts.fontBase64) registerArabicFont(doc, opts.fontBase64);
  const arabicReady = Boolean(opts.fontBase64);
  /** Sets the font for one string: the Arabic family for Arabic text, Helvetica otherwise. */
  const setFontFor = (text: string, helveticaStyle: "normal" | "bold") => {
    if (arabicReady && hasArabic(text)) doc.setFont(ARABIC_FONT_FAMILY, "normal");
    else doc.setFont("helvetica", helveticaStyle);
  };
  const draw = (text: string, x: number, y: number, style: "normal" | "bold" = "normal") => {
    setFontFor(text, style);
    doc.text(text, x, y);
  };

  const pageWidth = doc.internal.pageSize.getWidth();

  doc.setFontSize(18);
  draw(`Account Ledger: ${ledger.account.nameEn}`, 14, 22);

  doc.setFontSize(10);
  draw(`Generated: ${format(opts.generatedAt, "MMM dd, yyyy HH:mm")}`, 14, 30);
  draw(`Opening Balance: AED ${ledger.openingBalance.toFixed(2)}`, 14, 36);
  draw(opts.periodLabel, 14, 42);

  let yPos = 52;
  const colWidths = [25, 25, 65, 25, 25, 25];
  const headers = ["Date", "Entry #", "Description", "Debit", "Credit", "Balance"];

  doc.setFillColor(240, 240, 240);
  doc.rect(14, yPos - 4, pageWidth - 28, 8, "F");
  doc.setFontSize(9);

  let xPos = 14;
  headers.forEach((header, i) => {
    draw(header, xPos, yPos, "bold");
    xPos += colWidths[i];
  });

  yPos += 8;
  doc.setFontSize(8);

  const exportEntries = ledger.allEntries || ledger.entries;
  exportEntries.forEach((entry) => {
    if (yPos > 280) {
      doc.addPage();
      yPos = 20;
    }

    xPos = 14;
    const rowData = [
      format(parseCalendarDate(entry.date), "MMM dd"),
      entry.entryNumber.slice(-8),
      columnText(entryText, entry),
      entry.debit > 0 ? entry.debit.toFixed(2) : "-",
      entry.credit > 0 ? entry.credit.toFixed(2) : "-",
      entry.runningBalance.toFixed(2),
    ];

    rowData.forEach((cell, i) => {
      draw(cell, xPos, yPos);
      xPos += colWidths[i];
    });

    yPos += 6;
  });

  yPos += 8;
  draw(`Total Debit: AED ${ledger.totalDebit.toFixed(2)}`, 14, yPos, "bold");
  draw(`Total Credit: AED ${ledger.totalCredit.toFixed(2)}`, 90, yPos, "bold");
  draw(`Closing Balance: AED ${ledger.closingBalance.toFixed(2)}`, 14, yPos + 6, "bold");
  if (ledger.truncated) draw(LEDGER_TRUNCATED_NOTE_EN, 14, yPos + 12);
}
