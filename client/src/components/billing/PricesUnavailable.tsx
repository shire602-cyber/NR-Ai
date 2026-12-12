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
export function PricesUnavailable({
  className,
  inline = false,
}: {
  className?: string;
  /** A span, for use inside a paragraph or a sentence. */
  inline?: boolean;
}) {
  const locale = useI18n((s) => s.locale);
  const Tag = inline ? "span" : "p";
  return (
    <Tag role="status" data-testid="prices-unavailable" className={className}>
      {metaText(locale, "hxPricesUnavailable")}
    </Tag>
  );
}

/**
 * Renders `children()` once the price book is loaded, a neutral placeholder while loading, and the
 * unavailable state after failure. `fallback` only replaces the loading placeholder and
 * `failedFallback` only the failed state, so a skeleton never pulses forever after a failure.
 */
export function WhenPriced({
  children,
  fallback,
  failedFallback,
  placeholderClassName,
}: {
  children: () => ReactNode;
  /** Shown while the price book loads (default: the neutral placeholder). */
  fallback?: ReactNode;
  /** Shown after the load failed (default: the "prices unavailable" state; `null` shows nothing). */
  failedFallback?: ReactNode;
  placeholderClassName?: string;
}) {
  const status = usePriceBookStatus();
  if (status === "ready") return <>{children()}</>;
  if (status === "failed") {
    return <>{failedFallback === undefined ? <PricesUnavailable /> : failedFallback}</>;
  }
  return (
    <>{fallback === undefined ? <PricesPending className={placeholderClassName} /> : fallback}</>
  );
}
