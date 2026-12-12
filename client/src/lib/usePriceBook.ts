import { useEffect, useSyncExternalStore } from "react";
import {
  loadPriceBook,
  priceBookStatus,
  subscribePriceBook,
  type PriceBookStatus,
} from "./priceBook";

/**
 * Current status of the live price book ("loading" | "ready" | "failed"). A component that shows a
 * price calls this and renders a neutral placeholder while loading or "prices unavailable" after a
 * failed load. Mounting while not loaded starts (or retries) the load once without looping on
 * failure.
 */
export function usePriceBookStatus(): PriceBookStatus {
  const status = useSyncExternalStore(subscribePriceBook, priceBookStatus, priceBookStatus);
  const loaded = status === "ready";
  useEffect(() => {
    if (!loaded) void loadPriceBook();
  }, [loaded]);
  return status;
}

/**
 * True once the price book exists. A component that shows a price calls this and renders a
 * fallback while it is false; it re-renders when the book arrives.
 */
export function usePricesLoaded(): boolean {
  return usePriceBookStatus() === "ready";
}
