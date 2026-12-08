// Default currency for <Money> and chart tooltips below a provider (T-693). A screen that shows
// base-currency figures (Reports > Insights) wraps itself in <MoneyCurrencyContext.Provider> with
// the company base currency; an explicit `currency` prop on Money still wins. AED stays the
// fallback only where no provider is mounted.
import { createContext, useContext } from "react";

export const DEFAULT_MONEY_CURRENCY = "AED";

export const MoneyCurrencyContext = createContext<string>(DEFAULT_MONEY_CURRENCY);

export function useMoneyCurrency(): string {
  return useContext(MoneyCurrencyContext);
}

/** Company base currency as a provider value; blank or unknown falls back to AED. */
export function moneyCurrencyOf(baseCurrency: string | null | undefined): string {
  return baseCurrency?.trim() || DEFAULT_MONEY_CURRENCY;
}
