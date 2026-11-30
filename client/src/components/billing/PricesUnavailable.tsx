import type { ComponentType, ReactNode } from "react";
import { metaText } from "@/components/marketing/phase/meta-text";
import { useI18n } from "@/lib/i18n";
import { usePricesLoaded } from "@/lib/usePriceBook";

/**
 * Shown wherever a price would be, when the price book failed to load. Never a zero or a default
 * price: the owner edits prices as data, so any figure we guessed could be wrong.
 */
export function PricesUnavailable({ className }: { className?: string }) {
  const locale = useI18n((s) => s.locale);
  return (
    <p role="status" data-testid="prices-unavailable" className={className}>
      {metaText(locale, "hxPricesUnavailable")}
    </p>
  );
}

/** Renders `children()` once the price book is loaded, the unavailable state (or `fallback`) before. */
export function WhenPriced({
  children,
  fallback,
}: {
  children: () => ReactNode;
  fallback?: ReactNode;
}) {
  const loaded = usePricesLoaded();
  if (loaded) return <>{children()}</>;
  return <>{fallback === undefined ? <PricesUnavailable /> : fallback}</>;
}

/** Wrap a component that reads prices while rendering: it shows the unavailable state until the book loads. */
export function withPrices<P extends object>(Inner: ComponentType<P>): ComponentType<P> {
  function Priced(props: P) {
    const loaded = usePricesLoaded();
    return loaded ? <Inner {...props} /> : <PricesUnavailable />;
  }
  Priced.displayName = `withPrices(${Inner.displayName ?? Inner.name ?? "Component"})`;
  return Priced;
}
