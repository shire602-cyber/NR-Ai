/**
 * WQ2 (8.16): the supplier-credit (debit note) form. Pure helpers, so the prefill from a bill and
 * the totals are unit-tested. The figures shown are a preview: the server recomputes VAT from the
 * bill's VAT treatment (blocked / partial recovery / reverse charge) when the note is posted.
 */

export interface DebitNoteBill {
  id: string;
  vendor_id?: string | null;
  vendor_name: string;
  bill_number: string | null;
  currency: string;
  status: string;
  total_amount: string;
  open_balance?: number;
}

export const PAYABLE_BILL_STATUSES = ["approved", "partial", "overdue"];

export interface DebitNoteDraftLine {
  description: string;
  /** Amount before VAT (bill currency), as typed. */
  amount: string;
  vatRate: 0 | 5;
  accountId: string;
  /** A returned stock item (leaves inventory at cost on the server). */
  productId: string | null;
  /** Units returned to the supplier (a stock line only), 1 to `billedQuantity`. */
  quantity: number;
  /** Units the bill line billed (the most this line can return). */
  billedQuantity: number;
  /** The bill line's net amount in fils, so the credit follows the quantity returned. */
  billedAmountFils: number;
  /** Price reduction only: nothing goes back, stock does not move (no product sent). */
  priceOnly: boolean;
  /** The item's cost of sales account, the default for a price-only credit. */
  cogsAccountId: string | null;
}

// A UI preview: plain integer fils (shared/money would pull decimal.js into the page chunk).
const filsOrZero = (v: string | number | null | undefined) => {
  const n = Number(String(v ?? "").trim());
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : 0;
};
const fromFils = (f: number) => (f / 100).toFixed(2);

/** One credit line per bill line, at the bill line's net amount (the user lowers it). */
export function linesFromBill(
  lines: ReadonlyArray<{
    description: string;
    amount: string | number;
    vat_rate: string | number;
    vat_supply_type?: string | null;
    account_id: string | null;
    product_id?: string | null;
    quantity?: string | number | null;
    /** True only for a stock item; services and untracked items are plain expense lines. */
    stock_item?: boolean | null;
    product_cogs_account_id?: string | null;
  }>
): DebitNoteDraftLine[] {
  return lines.map((l) => ({
    description: l.description,
    amount: fromFils(filsOrZero(l.amount)),
    vatRate:
      Number(l.vat_rate) === 0 ||
      ["zero_rated", "exempt", "out_of_scope"].includes(String(l.vat_supply_type))
        ? 0
        : 5,
    accountId: l.account_id ?? "",
    // Only a stock item goes back by units; a service line (0.5 hours) is credited by amount.
    productId: l.stock_item === true ? (l.product_id ?? null) : null,
    quantity: Math.max(1, Math.round(Number(l.quantity) || 1)),
    billedQuantity: Math.max(1, Math.round(Number(l.quantity) || 1)),
    billedAmountFils: filsOrZero(l.amount),
    priceOnly: false,
    cogsAccountId: l.product_cogs_account_id ?? null,
  }));
}

/**
 * T-1073: the user names how many units go back. The credit follows the quantity pro rata (the
 * user may still edit it), so a part return never takes the whole line's amount. Stock lines only.
 */
export function withReturnQuantity(line: DebitNoteDraftLine, raw: string): DebitNoteDraftLine {
  if (!line.productId || line.priceOnly) return line;
  const n = Math.floor(Number(raw));
  const quantity = Number.isFinite(n) ? Math.min(Math.max(n, 1), line.billedQuantity) : 1;
  const amountFils = Math.round((line.billedAmountFils * quantity) / line.billedQuantity);
  return { ...line, quantity, amount: fromFils(amountFils) };
}

/**
 * Price reduction only on a stock line: no product is sent, so stock does not move, and the credit
 * goes to the item's cost of sales account (blank: the server's general expense), which the user
 * may change. Switching it off puts the line back to a return.
 */
export function withPriceOnly(line: DebitNoteDraftLine, on: boolean): DebitNoteDraftLine {
  if (!line.productId) return line;
  return { ...line, priceOnly: on, accountId: on ? (line.cogsAccountId ?? "") : "" };
}

/** A stock line returns a whole number of units, 1 to what the bill billed. */
export function returnQuantityValid(line: DebitNoteDraftLine): boolean {
  return (
    !line.productId ||
    line.priceOnly ||
    (Number.isInteger(line.quantity) && line.quantity >= 1 && line.quantity <= line.billedQuantity)
  );
}

/** The request lines: a stock line sends its product and the quantity the user chose. */
export function debitNoteRequestLines(lines: readonly DebitNoteDraftLine[]) {
  return lines.map((l) => ({
    description: l.description.trim(),
    amount: l.amount,
    vat_rate: l.vatRate,
    account_id: l.accountId || null,
    ...(l.productId && !l.priceOnly ? { product_id: l.productId, quantity: l.quantity } : {}),
  }));
}

/** Net, VAT (5% per line, rounded per line like the server) and total, in AED units. */
export function debitNoteTotals(lines: readonly DebitNoteDraftLine[]) {
  let net = 0;
  let vat = 0;
  for (const l of lines) {
    const f = filsOrZero(l.amount);
    net += f;
    if (l.vatRate === 5) vat += Math.round(f * 0.05);
  }
  return { subtotal: net / 100, vat: vat / 100, total: (net + vat) / 100 };
}

/** What is left of a note to apply to bills. */
export function debitNoteRemaining(n: {
  total_amount: string | number;
  amount_applied?: string | number | null;
}): number {
  return Math.max(0, (filsOrZero(n.total_amount) - filsOrZero(n.amount_applied)) / 100);
}
