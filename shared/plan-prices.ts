/*
 * The live price book: the one in-memory holder every price reader goes through.
 *
 * Prices are owner-controlled data (admin Pricing panel, `plan_prices` table, append-only), so no
 * price figure appears in this file or anywhere the browser bundles. The server fills the book
 * from the database (server/services/billing/plan-prices.ts, the only resolver); the browser fills
 * it from GET /api/billing/plans. Defaults for a database with no `plan_prices` row live in
 * shared/plan-price-defaults.ts, which only server code and tests may import.
 *
 * Amounts here are AED (excluding VAT) as plain numbers; storage is integer fils.
 */

export type BookPlanId = "starter" | "professional" | "enterprise";
export const BOOK_PLAN_IDS: readonly BookPlanId[] = ["starter", "professional", "enterprise"];

export interface PriceBook {
  starter: { monthly: number; yearly: number };
  professional: { monthly: number; yearly: number };
  enterprise: { monthly: number; yearly: number };
  /** Managed: a "from" display price per month (no checkout). */
  managedFromMonthly: number;
  /** The E-invoicing package: yearly only. */
  einvoiceYearly: number;
}

const KEY = Symbol.for("muhasib.planPriceBook");
type Holder = { [KEY]?: PriceBook | null };
const holder = globalThis as unknown as Holder;

export function setPriceBook(book: PriceBook): void {
  holder[KEY] = book;
}

/** Forget the book (tests, and the failure path: nothing priced is shown without one). */
export function clearPriceBook(): void {
  holder[KEY] = null;
}

export function hasPriceBook(): boolean {
  return !!holder[KEY];
}

/** The book, or null before the first load (the browser shows nothing priced until then). */
export function tryPriceBook(): PriceBook | null {
  return holder[KEY] ?? null;
}

export function getPriceBook(): PriceBook {
  const book = holder[KEY];
  if (!book) throw new Error("PRICE_BOOK_NOT_LOADED");
  return book;
}

interface CatalogPlanLike {
  id: string;
  pricing: { monthly: number | null; yearly: number | null } | null;
}

/** Build the book from the public catalog JSON (GET /api/billing/plans). Null when incomplete. */
export function priceBookFromCatalog(catalog: { plans: CatalogPlanLike[] }): PriceBook | null {
  const by = (id: string) => catalog.plans.find((p) => p.id === id)?.pricing ?? null;
  const out: Partial<PriceBook> = {};
  for (const id of BOOK_PLAN_IDS) {
    const p = by(id);
    if (!p || p.monthly === null || p.yearly === null) return null;
    out[id] = { monthly: p.monthly, yearly: p.yearly };
  }
  const managed = by("managed");
  const einvoice = by("einvoice");
  if (!managed || managed.monthly === null || !einvoice || einvoice.yearly === null) return null;
  out.managedFromMonthly = managed.monthly;
  out.einvoiceYearly = einvoice.yearly;
  return out as PriceBook;
}
