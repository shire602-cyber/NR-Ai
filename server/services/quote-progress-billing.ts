// Progress (staged) billing of a quote: pro-rates the quote's line and document
// discounts over the stages so that every stage keeps its share of the discount
// and the stages add up to the quote exactly (integer fils, the final stage
// absorbs the rounding remainder). Pure: no DB access.
//
// Known drift, by design: with fractional quantities each invoice rounds its own
// qty x price (and VAT per line), so gross and VAT can differ by 1 fil per stage
// from the quote. We do not true these up; discounts are the part kept exact.

import Decimal from "decimal.js";
import { fromFils } from "../../shared/money";
import { computeSalesDocument } from "./document-totals.service";

export interface QuoteStageLine {
  /** Quantity on the quote line. */
  quantity: number;
  /** Quantity already billed by earlier invoices. */
  billedBefore: number;
  /** Quantity billed by this stage (0 = line not in this stage). */
  billQty: number;
  unitPriceFils: number;
  vatRate: number;
  vatSupplyType?: string | null;
  discountType?: string | null;
  discountValue?: number | null;
}

export interface QuoteStageDiscounts {
  /** Discount to put on each invoice line of the stage (same order as the input). */
  lines: Array<{ discountType: "amount" | "percent" | null; discountValue: number | null }>;
  /** Document-level discount for the stage invoice (null = none). */
  document: { discountType: "amount" | "percent"; discountValue: number } | null;
  /** The stage's document discount in fils (0 when none). */
  documentDiscountFils: number;
}

const EPS = 1e-9;

function halfUp(d: Decimal): number {
  const n = d.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber();
  return Object.is(n, -0) ? 0 : n;
}

/** round(total x done / of); the complete share returns total exactly. */
export function proRateFils(total: number, done: number, of: number): number {
  if (done >= of - EPS) return total;
  if (done <= 0 || total === 0) return 0;
  return halfUp(new Decimal(total).times(done).dividedBy(of));
}

export function quoteStageDiscounts(
  lines: QuoteStageLine[],
  quoteDiscount: { type?: string | null; value?: number | string | null }
): QuoteStageDiscounts {
  const full = computeSalesDocument(
    lines.map((l) => ({
      quantity: l.quantity,
      unitPriceFils: l.unitPriceFils,
      vatRate: l.vatRate,
      vatSupplyType: l.vatSupplyType ?? null,
      discountType: l.discountType ?? null,
      discountValue: l.discountValue ?? null,
    })),
    { discountType: quoteDiscount.type ?? null, discountValue: quoteDiscount.value ?? null }
  );

  // Cumulative line discount and discounted base once `qtyOf(line)` units are billed.
  const cumulative = (qtyOf: (l: QuoteStageLine) => number) => {
    let base = 0;
    const lineDisc = lines.map((l, i) => {
      const q = qtyOf(l);
      const gross =
        q >= l.quantity - EPS
          ? full.lines[i].grossFils
          : halfUp(new Decimal(q).times(l.unitPriceFils));
      const d = proRateFils(full.lines[i].lineDiscountFils, q, l.quantity);
      base += gross - d;
      return d;
    });
    return { base, lineDisc };
  };
  const before = cumulative((l) => l.billedBefore);
  const after = cumulative((l) => l.billedBefore + l.billQty);
  const fullBase = full.grossFils - full.lineDiscountFils;
  const allAfter = lines.every((l) => l.billedBefore + l.billQty >= l.quantity - EPS);
  const allBefore = lines.every((l) => l.billedBefore >= l.quantity - EPS);
  const noneBefore = lines.every((l) => l.billedBefore <= EPS);

  const docDisc = full.documentDiscountFils;
  const cumDoc = (base: number, complete: boolean) =>
    complete ? docDisc : proRateFils(docDisc, base, fullBase);
  // The stage's own after-line base (billed lines only); never discount more than it.
  const stageBase = lines.reduce((sum, l, i) => {
    if (l.billQty <= 0) return sum;
    const gross = halfUp(new Decimal(l.billQty).times(l.unitPriceFils));
    return sum + gross - Math.min(after.lineDisc[i] - before.lineDisc[i], gross);
  }, 0);
  const documentDiscountFils = Math.max(
    0,
    Math.min(cumDoc(after.base, allAfter) - cumDoc(before.base, allBefore), stageBase)
  );

  const outLines = lines.map((l, i) => {
    const wholeLineOnce = l.billedBefore <= EPS && l.billQty >= l.quantity - EPS;
    if (wholeLineOnce || !l.discountType) {
      return {
        discountType: (l.discountType as "amount" | "percent" | null) ?? null,
        discountValue: l.discountType ? (l.discountValue ?? null) : null,
      };
    }
    const stageGross = halfUp(new Decimal(l.billQty).times(l.unitPriceFils));
    const fils = Math.min(after.lineDisc[i] - before.lineDisc[i], stageGross);
    return { discountType: "amount" as const, discountValue: Number(fromFils(fils)) };
  });

  const wholeQuote = allAfter && noneBefore;
  const document =
    wholeQuote && quoteDiscount.type && quoteDiscount.value != null && docDisc > 0
      ? {
          discountType: quoteDiscount.type as "amount" | "percent",
          discountValue: Number(quoteDiscount.value),
        }
      : documentDiscountFils > 0
        ? {
            discountType: "amount" as const,
            discountValue: Number(fromFils(documentDiscountFils)),
          }
        : null;
  return { lines: outLines, document, documentDiscountFils };
}
