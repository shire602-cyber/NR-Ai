/**
 * Credit note lines copied from an invoice keep everything that decides the credited amount and
 * the stock return: product, discount, cost centre, income account and profit-margin treatment.
 * The server checks them against the invoice (quantity returnable, amounts per tax treatment).
 */
import { allocate } from "@shared/money";

export interface InvoiceLineForCredit {
  description: string;
  quantity: number | string;
  unitPrice: number | string;
  vatRate: number | string;
  vatSupplyType?: string | null;
  discountType?: string | null;
  discountValue?: number | string | null;
  productId?: string | null;
  costCenterId?: string | null;
  revenueAccountId?: string | null;
  marginScheme?: boolean | null;
  marginPurchaseCost?: number | string | null;
}

export interface CreditFormLine {
  description: string;
  quantity: number;
  unitPrice: number;
  vatRate: number;
  vatSupplyType?: string;
  discountType?: "amount" | "percent";
  discountValue?: number;
  productId?: string;
  costCenterId?: string;
  revenueAccountId?: string;
  marginScheme?: boolean;
  marginPurchaseCost?: number;
  /** Quantity on the invoice line, to scale amounts when the credited quantity is lower. */
  sourceQuantity?: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export function creditLineFromInvoiceLine(l: InvoiceLineForCredit): CreditFormLine {
  const quantity = Number(l.quantity);
  const margin = l.marginScheme === true;
  return {
    description: l.description,
    quantity,
    unitPrice: Number(l.unitPrice),
    vatRate: Number(l.vatRate),
    vatSupplyType: l.vatSupplyType ?? undefined,
    discountType:
      l.discountType === "amount" || l.discountType === "percent" ? l.discountType : undefined,
    discountValue: l.discountType && l.discountValue != null ? Number(l.discountValue) : undefined,
    productId: l.productId ?? undefined,
    costCenterId: l.costCenterId ?? undefined,
    revenueAccountId: l.revenueAccountId ?? undefined,
    marginScheme: margin || undefined,
    marginPurchaseCost: margin ? Number(l.marginPurchaseCost ?? 0) : undefined,
    sourceQuantity: quantity,
  };
}

/** The line as the credit-note API takes it; amounts that belong to the full quantity scale down. */
export function creditLinePayload(
  l: CreditFormLine,
  vat: { vatRate: number; vatSupplyType: string }
) {
  const ratio =
    l.sourceQuantity && l.sourceQuantity > 0 ? Number(l.quantity) / l.sourceQuantity : 1;
  const scaled = (n: number) => round2(n * Math.min(ratio, 1));
  return {
    description: l.description,
    quantity: Number(l.quantity),
    unitPrice: round2(Number(l.unitPrice)),
    ...vat,
    ...(l.discountType && l.discountValue != null
      ? {
          discountType: l.discountType,
          discountValue: l.discountType === "amount" ? scaled(l.discountValue) : l.discountValue,
        }
      : {}),
    ...(l.productId ? { productId: l.productId } : {}),
    ...(l.costCenterId ? { costCenterId: l.costCenterId } : {}),
    ...(l.revenueAccountId ? { revenueAccountId: l.revenueAccountId } : {}),
    ...(l.marginScheme
      ? { marginScheme: true, marginPurchaseCost: scaled(l.marginPurchaseCost ?? 0) }
      : {}),
  };
}

export interface InvoiceDiscount {
  type: "amount" | "percent";
  value: number;
  /** Sum over the invoice's lines of quantity x price less the line discount (fils). */
  baseFils: number;
}

const fils = (n: number) => Math.round(n * 100);

/** Quantity x price less the line's own discount, in fils (what the whole-invoice discount applies to). */
export function creditLineBaseFils(l: CreditFormLine): number {
  const gross = fils(Number(l.quantity) * Number(l.unitPrice));
  if (!l.discountType || l.discountValue == null) return gross;
  const ratio =
    l.sourceQuantity && l.sourceQuantity > 0 ? Number(l.quantity) / l.sourceQuantity : 1;
  const off =
    l.discountType === "percent"
      ? Math.round((gross * l.discountValue) / 100)
      : fils(l.discountValue * Math.min(1, ratio));
  return Math.max(0, gross - off);
}

/**
 * What the credit will come to, shown before saving. The server works the final figures out from
 * the invoice (and takes the rounding fils on the last credit); this uses the same rule: the
 * invoice's percentage, or its amount pro-rata, shared over the lines, VAT on each net.
 */
export function previewCreditTotals(lines: CreditFormLine[], discount: InvoiceDiscount | null) {
  const bases = lines.map(creditLineBaseFils);
  const base = bases.reduce((a, b) => a + b, 0);
  const grossFils = lines.reduce((a, l) => a + fils(Number(l.quantity) * Number(l.unitPrice)), 0);
  let share = 0;
  if (discount && base > 0) {
    share =
      discount.type === "percent"
        ? Math.round((base * discount.value) / 100)
        : Math.min(
            base,
            Math.round((fils(discount.value) * base) / Math.max(discount.baseFils, base))
          );
  }
  const shares = share > 0 ? allocate(share, bases) : bases.map(() => 0);
  let vat = 0;
  const net = bases.reduce((a, b, i) => {
    const price = b - shares[i];
    const l = lines[i];
    if (l.marginScheme) {
      // The price includes VAT, charged on the margin only.
      const rate = Number(l.vatRate || 0);
      const ratio =
        l.sourceQuantity && l.sourceQuantity > 0 ? Number(l.quantity) / l.sourceQuantity : 1;
      const cost = fils(Number(l.marginPurchaseCost ?? 0) * Math.min(1, ratio));
      const lineVat = Math.round((Math.max(0, price - cost) * rate) / (1 + rate));
      vat += lineVat;
      return a + price - lineVat;
    }
    vat += Math.round(price * Number(l.vatRate || 0));
    return a + price;
  }, 0);
  return {
    subtotal: net / 100,
    lineDiscount: (grossFils - base) / 100,
    invoiceDiscount: share / 100,
    vat: vat / 100,
    total: (net + vat) / 100,
  };
}
