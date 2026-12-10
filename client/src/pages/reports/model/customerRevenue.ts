// Net (ex-VAT) customer revenue aggregation in company base currency (T-1064).
import { amountInAed } from "./reportDocuments";
import type { CustomerRevenueRow, InvoiceReportRow } from "./reportTypes";
import { nonRevenueInvoiceStatuses } from "./reportWorkspace";

function parseFiniteNumber(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

/** Round half away from zero to 2 decimal places (fils); non-finite input returns 0. */
export function roundMoney2(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = (Math.sign(value) * Math.round(Math.abs(value) * 100)) / 100;
  return rounded === 0 ? 0 : rounded;
}

/**
 * Net (ex-VAT) amount of an invoice or credit note in base currency (AED), rounded to 2dp.
 * Credit notes carry negative subtotal/total/baseCurrencyAmount and remain negative here.
 */
export function netBaseAmount(invoice: InvoiceReportRow): number {
  const subtotal = parseFiniteNumber(invoice.subtotal);
  const exchangeRate = parseFiniteNumber(invoice.exchangeRate);
  if (subtotal !== null && exchangeRate !== null && exchangeRate > 0) {
    return roundMoney2(subtotal * exchangeRate);
  }

  const total = parseFiniteNumber(invoice.total);
  const vatAmount = parseFiniteNumber(invoice.vatAmount);
  if (total !== null && total !== 0 && vatAmount !== null) {
    return roundMoney2((amountInAed(invoice) * (total - vatAmount)) / total);
  }

  return roundMoney2(amountInAed(invoice));
}

/** Aggregate net (ex-VAT) base-currency revenue by customer. */
export function customerRevenueRows(invoices: InvoiceReportRow[]): CustomerRevenueRow[] {
  const summaries = new Map<string, CustomerRevenueRow>();
  for (const invoice of invoices) {
    if (nonRevenueInvoiceStatuses.has(invoice.status)) continue;
    const customerName = invoice.customerName || "Unknown Customer";
    const summary = summaries.get(customerName) ?? {
      customerName,
      invoiceCount: 0,
      amountAed: 0,
    };
    summary.invoiceCount += 1;
    summary.amountAed = roundMoney2(summary.amountAed + netBaseAmount(invoice));
    summaries.set(customerName, summary);
  }
  return Array.from(summaries.values()).sort((a, b) => b.amountAed - a.amountAed);
}
