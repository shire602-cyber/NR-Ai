/**
 * T-1080: the lines of a recurring-invoice template, between the stored template (or the invoice
 * it was made from), the editor form and the save payload.
 *
 * Every field the editor cannot show (line discount, product, cost centre, income account,
 * profit-margin scheme) is carried in the form line and sent back unchanged, so "Make recurring"
 * and saving a template without edits reproduce the source lines to the fils. Pure and
 * isomorphic so tests can run it without rendering the page.
 */
import type { InvoiceFormLine } from "./invoice-totals";

export interface RecurringFormLine {
  description: string;
  quantity: number;
  unitPrice: number;
  vatRate: number;
  vatSupplyType?: string;
  discountType?: "percent" | "amount";
  discountValue?: number;
  productId?: string;
  costCenterId?: string;
  revenueAccountId?: string;
  marginScheme?: boolean;
  marginPurchaseCost?: number;
}

type Loose = Record<string, unknown>;

const text = (v: unknown): string | undefined =>
  typeof v === "string" && v.length > 0 ? v : undefined;
const finite = (v: unknown): number | undefined => {
  if (v === null || v === undefined || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};

/** A stored template line, or a line of the invoice being made recurring, as a form line. */
export function toFormLine(raw: unknown): RecurringFormLine {
  const l = (raw ?? {}) as Loose;
  const discountType =
    l.discountType === "percent" || l.discountType === "amount" ? l.discountType : undefined;
  const discountValue = finite(l.discountValue);
  const margin = l.marginScheme === true;
  return {
    description: String(l.description ?? ""),
    quantity: Number(l.quantity),
    unitPrice: Number(l.unitPrice),
    vatRate: Number(l.vatRate),
    vatSupplyType: text(l.vatSupplyType),
    ...(discountType && discountValue !== undefined ? { discountType, discountValue } : {}),
    ...(text(l.productId) ? { productId: text(l.productId) } : {}),
    ...(text(l.costCenterId) ? { costCenterId: text(l.costCenterId) } : {}),
    ...(text(l.revenueAccountId) ? { revenueAccountId: text(l.revenueAccountId) } : {}),
    ...(margin
      ? { marginScheme: true, marginPurchaseCost: finite(l.marginPurchaseCost) ?? 0 }
      : {}),
  };
}

/** The line payload: an explicit supply type wins; otherwise 5% is standard, 0% zero-rated. */
export function recurringLinePayload(l: RecurringFormLine) {
  const vat = Number(l.vatRate) > 0 ? 0.05 : 0;
  const supply =
    l.vatSupplyType && vat > 0 === (l.vatSupplyType === "standard_rated")
      ? l.vatSupplyType
      : vat > 0
        ? "standard_rated"
        : "zero_rated";
  return {
    description: l.description,
    quantity: Number(l.quantity),
    unitPrice: Math.round(Number(l.unitPrice) * 100) / 100,
    vatRate: vat,
    vatSupplyType: supply,
    ...(l.discountType && l.discountValue !== undefined
      ? { discountType: l.discountType, discountValue: l.discountValue }
      : {}),
    ...(l.productId ? { productId: l.productId } : {}),
    ...(l.costCenterId ? { costCenterId: l.costCenterId } : {}),
    ...(l.revenueAccountId ? { revenueAccountId: l.revenueAccountId } : {}),
    ...(l.marginScheme
      ? {
          marginScheme: true,
          marginPurchaseCost: Math.round(Number(l.marginPurchaseCost ?? 0) * 100) / 100,
        }
      : {}),
  };
}

/** A form line as the invoice-totals engine takes it (the editor's totals match the server's). */
export function totalsLine(l: Partial<RecurringFormLine> | undefined): InvoiceFormLine {
  const line = l ?? {};
  const supply =
    line.vatSupplyType && line.vatSupplyType !== "standard_rated"
      ? line.vatSupplyType
      : Number(line.vatRate) > 0
        ? "standard_rated"
        : "zero_rated";
  return {
    quantity: Number(line.quantity || 0),
    unitPrice: Number(line.unitPrice || 0),
    vatSupplyType: supply,
    discountPercent: line.discountType === "percent" ? Number(line.discountValue) : 0,
    discountAmount: line.discountType === "amount" ? Number(line.discountValue) : 0,
    marginScheme: !!line.marginScheme,
    marginPurchaseCost: line.marginPurchaseCost ?? 0,
  };
}

/**
 * An invoice with a document-level discount or reverse charge cannot be made recurring: a
 * template has nowhere to keep them, so every cycle would be billed at the wrong amount.
 */
export function recurringBlockReason(inv: {
  discountType?: string | null;
  discountValue?: number | string | null;
  reverseCharge?: boolean | null;
}): "documentDiscount" | "reverseCharge" | null {
  if (inv.discountType && Number(inv.discountValue) > 0) return "documentDiscount";
  if (inv.reverseCharge) return "reverseCharge";
  return null;
}
