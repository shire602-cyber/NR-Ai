import { priceBookFromCatalog, setPriceBook, tryPriceBook } from "@shared/plan-prices";
import { apiUrl } from "./api";

/**
 * Plan prices are admin data (Admin > Pricing), so the browser never carries a price figure: the
 * book is loaded from the public catalog (GET /api/billing/plans) and every price helper in
 * shared/plans.ts reads it. main.tsx starts the load in parallel with the app chunks. The load can
 * fail or finish after a chunk evaluates, so nothing may read a price at import time: price readers
 * go through `usePricesLoaded()` (lib/usePriceBook.ts) and show an explicit "prices unavailable"
 * state until the book exists. Dependency-free on purpose: it lives in the startup chunk.
 */
let pending: Promise<boolean> | null = null;
let failed = false;
const listeners = new Set<() => void>();

export type PriceBookStatus = "loading" | "ready" | "failed";

export function priceBookStatus(): PriceBookStatus {
  if (tryPriceBook()) return "ready";
  return failed ? "failed" : "loading";
}

/** Per-attempt network timeout, so a hung request cannot hold the first paint of a public page. */
export const PRICE_FETCH_TIMEOUT_MS = 6000;

export function subscribePriceBook(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify(): void {
  for (const l of [...listeners]) l();
}

export function loadPriceBook(): Promise<boolean> {
  if (tryPriceBook()) return Promise.resolve(true);
  pending ??= (async () => {
    failed = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), PRICE_FETCH_TIMEOUT_MS);
      try {
        const res = await fetch(apiUrl("/api/billing/plans"), {
          credentials: "same-origin",
          signal: controller.signal,
        });
        if (res.ok) {
          const book = priceBookFromCatalog(await res.json());
          if (book) {
            setPriceBook(book);
            pending = null;
            notify();
            return true;
          }
        }
      } catch {
        // timeout, offline or bad JSON: retry below
      } finally {
        clearTimeout(timer);
      }
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    }
    failed = true;
    pending = null;
    notify();
    return false;
  })();
  return pending;
}

/** Replace the book from a catalog the page already fetched (keeps one source on a page). */
export function applyCatalogPrices(catalog: Parameters<typeof priceBookFromCatalog>[0]): void {
  const book = priceBookFromCatalog(catalog);
  if (book) {
    setPriceBook(book);
    notify();
  }
}
