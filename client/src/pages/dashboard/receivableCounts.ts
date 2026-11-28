import { uaeToday } from "@shared/uae-date";
import { overdueDaysFor } from "@/lib/invoice-overdue";

const OPEN_INVOICE_STATUSES = new Set(["sent", "partial"]);

/** Open / overdue receivable counts for the Receivables sub-line ("3 invoices · 2 overdue"). */
export function receivableCounts(invoices: any[] | undefined, asOf: string | undefined) {
  const today = asOf ?? uaeToday();
  let open = 0;
  let overdue = 0;
  for (const invoice of invoices ?? []) {
    if (!OPEN_INVOICE_STATUSES.has(String(invoice.status))) continue;
    // E1 (J1-r2): a credit note is not a receivable, and a settled invoice owes nothing.
    if (invoice.invoiceType === "credit_note") continue;
    if (typeof invoice.openBalance === "number" && !(invoice.openBalance > 0)) continue;
    open += 1;
    // Same day rule as the Invoices badge (calendarDateKey), so a due date stored as a 20:00Z
    // instant counts as the Dubai day it encodes.
    if (invoice.dueDate && overdueDaysFor(invoice.dueDate, today) > 0) overdue += 1;
  }
  return { open, overdue };
}
