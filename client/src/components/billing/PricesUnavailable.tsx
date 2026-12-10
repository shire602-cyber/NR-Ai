import type { ReactNode } from "react";
import { metaText } from "@/components/marketing/phase/meta-text";
import { useI18n } from "@/lib/i18n";
import { usePriceBookStatus } from "@/lib/usePriceBook";
import { cn } from "@/lib/utils";

const DEFAULT_PLACEHOLDER_CLASS =
  "min-h-40 w-full rounded-xl bg-muted/40 animate-pulse motion-reduce:animate-none";

/**
 * Neutral placeholder while the live price book is loading. Shows no text, zero, default figure,
 * or "unavailable" message before a fetch has actually failed.
 */
export function PricesPending({
  className,
  placeholderClassName = DEFAULT_PLACEHOLDER_CLASS,
}: {
  className?: string;
  placeholderClassName?: string;
}) {
  return (
    <div
      aria-busy="true"
      data-testid="prices-loading"
      className={cn(placeholderClassName, className)}
    />
  );
}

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

/**
 * Renders `children()` once the price book is loaded, a neutral placeholder while loading, and the
 * unavailable state after failure (or `fallback` whenever the book is not ready).
 */
export function WhenPriced({
  children,
  fallback,
  placeholderClassName,
}: {
  children: () => ReactNode;
  fallback?: ReactNode;
  placeholderClassName?: string;
}) {
  const status = usePriceBookStatus();
  if (status === "ready") return <>{children()}</>;
  if (status === "failed") {
    return <>{fallback === undefined ? <PricesUnavailable /> : fallback}</>;
  }
  return (
    <>{fallback === undefined ? <PricesPending className={placeholderClassName} /> : fallback}</>
  );
}
