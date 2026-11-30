import { priceBookFromCatalog, setPriceBook, tryPriceBook } from "@shared/plan-prices";
import { apiUrl } from "./api";

/**
 * Plan prices are admin data (Admin > Pricing), so the browser never carries a price figure: the
 * book is loaded from the public catalog (GET /api/billing/plans) before the first render
 * (main.tsx starts it in parallel with the app chunks) and every price helper in
 * shared/plans.ts reads it. Dependency-free on purpose: it lives in the startup chunk.
 */
let pending: Promise<boolean> | null = null;

export function loadPriceBook(): Promise<boolean> {
  if (tryPriceBook()) return Promise.resolve(true);
  pending ??= (async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(apiUrl("/api/billing/plans"), { credentials: "same-origin" });
        if (res.ok) {
          const book = priceBookFromCatalog(await res.json());
          if (book) {
            setPriceBook(book);
            return true;
          }
        }
      } catch {
        // retry below
      }
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    }
    pending = null;
    return false;
  })();
  return pending;
}

/** Replace the book from a catalog the page already fetched (keeps one source on a page). */
export function applyCatalogPrices(catalog: Parameters<typeof priceBookFromCatalog>[0]): void {
  const book = priceBookFromCatalog(catalog);
  if (book) setPriceBook(book);
}
