/** T-421: pure helpers for matching a bank line to one (possibly foreign-currency) document. */
import { ApiError } from "@/lib/queryClient";
import { mulRate } from "@shared/money";

export interface MatchDocument {
  id: string;
  type: "invoice" | "bill";
  number: string;
  party: string;
  currency: string;
  /** Document rate to the base currency (the default for the posting rate). */
  rate: number;
  /** Open balance in the document's own currency. */
  openBalance: number;
  status: string;
}

const OPEN_STATUSES = new Set(["sent", "posted", "partial", "overdue", "approved"]);

export const num = (v: unknown, fallback = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

/** Normalises the invoice list (camelCase) and the bill list (snake_case) rows. */
export function toMatchDocuments(
  type: "invoice" | "bill",
  rows: Array<Record<string, unknown>> | undefined
): MatchDocument[] {
  return (rows ?? [])
    .map((r) => ({
      id: String(r.id ?? ""),
      type,
      number: String((type === "invoice" ? r.number : (r.bill_number ?? r.billNumber)) ?? ""),
      party: String((type === "invoice" ? r.customerName : (r.vendor_name ?? r.vendorName)) ?? ""),
      currency: String(r.currency ?? "").toUpperCase(),
      rate: num(r.exchangeRate ?? r.exchange_rate, 1) || 1,
      openBalance: num(r.openBalance ?? r.open_balance, num(r.total ?? r.total_amount)),
      status: String(r.status ?? ""),
    }))
    .filter((d) => d.id && OPEN_STATUSES.has(d.status));
}

/** True when the document is not in the bank line's currency. */
export const isForeignDocument = (docCurrency: string, lineCurrency: string) =>
  !!docCurrency && docCurrency.toUpperCase() !== lineCurrency.toUpperCase();

/** A split only takes documents in the line's own currency (the server refuses the rest). */
export function splitEligibleDocuments<T extends { currency?: string | null }>(
  docs: T[],
  lineCurrency: string
): T[] {
  return docs.filter((d) => !d.currency || !isForeignDocument(d.currency, lineCurrency));
}

/**
 * The base-currency cash leg the server will post, in fils (mirrors the server's postedCashFils:
 * invoices and bills both round the fils product half-up at a 6dp rate, T-472).
 */
export function cashLegFils(type: "invoice" | "bill", amountFils: number, rate: number): number {
  if (!(amountFils > 0 && rate > 0)) return 0;
  try {
    return mulRate(amountFils, rate);
  } catch {
    // Out-of-range typed input (MoneyError): treat as no cash leg so the dialog stays blocked
    // with its normal validation message instead of crashing the render.
    return 0;
  }
}

export const toFilsLocal = (v: string) => Math.round(num(v) * 100);
export const fmt = (fils: number) => (fils / 100).toFixed(2);

/** Prefill: the open balance, capped at what the line can pay at the document rate. */
export function defaultForeignAmount(doc: MatchDocument, lineFils: number): string {
  const cap = doc.rate > 0 ? lineFils / 100 / doc.rate : doc.openBalance;
  const amount = Math.min(doc.openBalance, cap);
  return amount > 0 ? amount.toFixed(2) : "";
}

const MATCH_ERROR_CODES = [
  "BANK_MATCH_AMOUNT_REQUIRED",
  "BANK_MATCH_AMOUNT_MISMATCH",
  "BANK_MATCH_SPLIT_FOREIGN",
  "BANK_MATCH_CURRENCY_MISMATCH",
  // T-433: cross-currency transfers.
  "TRANSFER_COUNTERPART_REQUIRED",
  "COUNTERPART_AMOUNT_MISMATCH",
];

/** T-433: a cross-currency transfer with no counterpart line needs the other side's amount. */
export const transferNeedsOtherAmount = (
  lineCurrency: string,
  otherCurrency: string,
  counterpart: string
) => lineCurrency.toUpperCase() !== otherCurrency.toUpperCase() && counterpart === "none";

/** Catalog copy for the match refusals; anything else keeps the app's usual error text. */
export function matchErrorText(error: unknown, tr: (k: string) => string): string | undefined {
  const code = error instanceof ApiError ? error.body?.code : undefined;
  return typeof code === "string" && MATCH_ERROR_CODES.includes(code)
    ? tr(`banking.match.err.${code}`)
    : (error as Error | undefined)?.message;
}

/** The fields of a flagged suggestion this dialog needs. */
export interface ForeignSuggestion {
  matchedType: string;
  matchedId: string;
  matchedDescription?: string;
  foreignDocument?: boolean;
  documentCurrency?: string;
  documentOpenAmount?: number;
  documentBookingRate?: number;
}

/** True when the suggestion can open the single-document flow. */
export const canMatchWithRate = (s: ForeignSuggestion) =>
  !!s.foreignDocument &&
  (s.matchedType === "invoice" || s.matchedType === "bill") &&
  !!s.documentCurrency;
