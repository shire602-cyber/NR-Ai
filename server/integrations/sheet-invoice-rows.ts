// T-588: pure parsing of Google Sheets invoice rows. Amounts are integer fils (shared/money.ts),
// never parseFloat; the sheet's status column is ignored (imports are always drafts).
import { todayDubai } from "@shared/accounting-date";
import { tryToFils } from "@shared/money";

export interface ParsedSheetInvoice {
  /** 1-based sheet row number (header is row 1). */
  rowNumber: number;
  invoiceNumber: string;
  customerName: string;
  customerEmail: string;
  customerTrn: string;
  issueDate: string;
  dueDate: string;
  subtotalFils: number;
  vatFils: number;
  totalFils: number;
  /** Always "draft": the sheet's status column is ignored. */
  status: "draft";
  notes: string;
}

export interface RejectedSheetInvoice {
  rowNumber: number;
  invoiceNumber: string;
  error: string;
}

const TOTAL_TOLERANCE_FILS = 1;

function cellText(cell: unknown): string {
  return cell === null || cell === undefined ? "" : String(cell).trim();
}

/** "1,234.50" -> 123450; "" -> null (blank); unparseable -> undefined. */
export function parseSheetAmount(cell: unknown): number | null | undefined {
  // Numeric cells arrive as raw doubles (61.725, 0.1+0.2): round half-up. Text stays strict.
  if (typeof cell === "number") return tryToFils(cell, { rounding: "halfUp" }) ?? undefined;
  const text = cellText(cell);
  if (text === "") return null;
  const cleaned = text.replace(/,/g, "");
  if (!/^-?\d+(\.\d+)?$/.test(cleaned)) return undefined;
  return tryToFils(cleaned) ?? undefined;
}

export function parseSheetInvoiceRows(rows: unknown[][]): {
  invoices: ParsedSheetInvoice[];
  rejected: RejectedSheetInvoice[];
} {
  const invoices: ParsedSheetInvoice[] = [];
  const rejected: RejectedSheetInvoice[] = [];

  rows.forEach((row, index) => {
    const rowNumber = index + 2;
    const invoiceNumber = cellText(row[0]);
    const subtotal = parseSheetAmount(row[6]);
    // Fully blank amount rows are skipped as before (not an error).
    if (subtotal === null && !invoiceNumber) return;
    const reject = (error: string) => rejected.push({ rowNumber, invoiceNumber, error });

    if (subtotal === undefined || subtotal === null)
      return reject("Subtotal is missing or not a valid amount");
    if (subtotal <= 0) return reject("Subtotal must be greater than zero");
    const vat = parseSheetAmount(row[7]);
    if (vat === undefined) return reject("VAT amount is not a valid amount");
    const vatFils = vat ?? 0;
    if (vatFils < 0) return reject("VAT amount cannot be negative");
    const stated = parseSheetAmount(row[8]);
    if (stated === undefined) return reject("Total is not a valid amount");

    const totalFils = subtotal + vatFils;
    if (stated !== null && Math.abs(stated - totalFils) > TOTAL_TOLERANCE_FILS) {
      return reject("Total does not equal subtotal plus VAT");
    }

    invoices.push({
      rowNumber,
      invoiceNumber,
      customerName: cellText(row[1]),
      customerEmail: cellText(row[2]),
      customerTrn: cellText(row[3]),
      issueDate: cellText(row[4]),
      dueDate: cellText(row[5]) || todayDubai(),
      subtotalFils: subtotal,
      vatFils,
      totalFils,
      status: "draft",
      notes: cellText(row[10]),
    });
  });

  return { invoices, rejected };
}
