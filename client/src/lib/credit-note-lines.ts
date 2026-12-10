/**
 * Credit note lines copied from an invoice keep everything that decides the credited amount and
 * the stock return: product, discount, cost centre, income account and profit-margin treatment.
 * The server checks them against the invoice (quantity returnable, amounts per tax treatment).
 */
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
