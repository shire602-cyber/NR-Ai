import { useEffect, useSyncExternalStore } from "react";
import { tryPriceBook } from "@shared/plan-prices";
import { loadPriceBook, subscribePriceBook } from "./priceBook";

/**
 * True once the price book exists. A component that shows a price calls this and renders the
 * "prices unavailable" state while it is false; it re-renders when the book arrives. The first
 * false reading also starts (or retries) the load, so a failed first attempt heals on its own.
 */
export function usePricesLoaded(): boolean {
  const loaded = useSyncExternalStore(
    subscribePriceBook,
    () => tryPriceBook() !== null,
    () => tryPriceBook() !== null
  );
  useEffect(() => {
    if (!loaded) void loadPriceBook();
  }, [loaded]);
  return loaded;
}
