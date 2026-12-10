import { useState, type ReactNode } from "react";
import { Link } from "wouter";
import { Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { PricesPending, PricesUnavailable } from "@/components/billing/PricesUnavailable";
import { usePriceBookStatus } from "@/lib/usePriceBook";
import { formatMoneyParts, formatMoneyText } from "@/lib/format-money";
import { formatMessage, useTranslation } from "@/lib/i18n";
import { planContactHref } from "@/lib/planContact";
import { signupPlanUrl } from "@/components/auth/signup-plan";
import { isPaidPlanId, PRACTICE_PLAN_ID } from "@shared/plans";
import {
  EINVOICE_PACKAGE,
  displayCycle,
  displayPrice,
  planAudienceKey,
  planNameKey,
  planPrice,
  yearlySaving,
  type BillingCycle,
  type PaidPlan,
  type Plan,
} from "./plans";

/*
 * The one plan card (WP-B): /pricing, the landing pricing strip and the in-app billing page use
 * this component, so a plan reads the same everywhere. Styled with app tokens (Tailwind), not
 * the .mk-root scope, so it renders correctly inside the signed-in shell too.
 *
 * Anatomy, top to bottom: optional "Most popular" caption · name · audience (fixed 40 px block
 * so prices align across a row) · price line · billed-as line (or a spacer) · full-width CTA ·
 * hairline · "Includes" lead-in · up to six bullets. The featured plan is the inverse surface.
 */

/** Price line: currency code (caption) + figure + "per month"; mirrors for Arabic. */
export function PlanPrice({
  amount,
  className,
  inverse,
  cycle = "monthly",
  from,
  compact,
}: {
  amount: number;
  /** Managed: the figure is a starting price ("From"). */
  from?: boolean;
  className?: string;
  inverse?: boolean;
  /** "yearly" labels the figure "per year" (the plan's explicit yearly price). */
  cycle?: BillingCycle;
  compact?: boolean;
}) {
  const { t, locale } = useTranslation();
  const parts = formatMoneyParts(amount, "AED", locale, { fractionDigits: 0 });
  const code = (
    <span
      className={cn(
        "text-caption font-medium",
        inverse ? "text-surface-inverse-muted" : "text-muted-foreground"
      )}
    >
      {parts.currency}
    </span>
  );
  return (
    <p className={cn("mk-tier__price flex items-baseline gap-1.5", className)}>
      {from ? (
        <span
          className={cn(
            "text-small",
            inverse ? "text-surface-inverse-muted" : "text-muted-foreground"
          )}
        >
          {t["marketing.pricingFrom"]}
        </span>
      ) : null}
      {parts.currencyPosition === "start" && code}
      <strong
        className={cn(
          "money font-semibold tracking-[-0.03em]",
          compact ? "text-[1.75rem] leading-[2.25rem]" : "text-[2.75rem] leading-[3rem]",
          !inverse && "text-card-foreground"
        )}
        dir="ltr"
      >
        {parts.amount}
      </strong>
      {parts.currencyPosition === "end" && code}
      <span
        className={cn(
          "ms-1 text-small",
          inverse ? "text-surface-inverse-muted" : "text-muted-foreground"
        )}
      >
        {t[cycle === "yearly" ? "marketing.pricingPerYear" : "marketing.pricingPerMonth"]}
      </span>
    </p>
  );
}

export interface PlanCardProps {
  plan: Plan;
  cycle: BillingCycle;
  /** Replaces the default CTA (e.g. the billing page's "Current plan" / "Contact us"). */
  action?: ReactNode;
  /** Hide the bullets (the landing strip shows the header only). */
  compact?: boolean;
  headingLevel?: "h2" | "h3" | "h4";
  showFeaturedCaption?: boolean;
  className?: string;
}

export function PlanCard(props: PlanCardProps) {
  const status = usePriceBookStatus();
  // Practice is quoted (no figure); every other card prints a price, so it waits for the price book.
  if (props.plan.id !== PRACTICE_PLAN_ID && status !== "ready") {
    return status === "failed" ? (
      <PricesUnavailable className={props.className} />
    ) : (
      <PricesPending
        className={cn(
          "rounded-2xl",
          props.compact ? "min-h-[14rem] md:min-h-[15rem]" : "min-h-[32rem] md:min-h-[36rem]",
          props.className
        )}
      />
    );
  }
  return <PlanCardView {...props} />;
}

function PlanCardView({
  plan,
  cycle,
  action,
  compact,
  headingLevel = "h2",
  showFeaturedCaption = true,
  className,
}: PlanCardProps) {
  const { t, locale } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const featured = !!plan.featured;
  const price = displayPrice(plan, cycle);
  // Only the three self-serve plans have a yearly saving to state; Practice and Managed are quoted.
  const paid = isPaidPlanId(plan.id) ? (plan as PaidPlan) : null;
  const Heading = headingLevel;
  const name = t[planNameKey(plan.id)];

  const defaultAction =
    plan.cta === "quote" ? (
      <Button asChild variant="outline" className="h-10 w-full">
        <a href={planContactHref(name)} data-testid={`button-plan-${plan.id}`}>
          {t["marketing.pricingGetQuote"]}
        </a>
      </Button>
    ) : paid && plan.cta === "contact" ? (
      <>
        <Button asChild variant="outline" className={cn("h-10 w-full", featured && "border-0")}>
          <a href={planContactHref(name)} data-testid={`button-plan-${plan.id}`}>
            {t["marketing.pricingTalkToUs"]}
          </a>
        </Button>
        <Link
          href={signupPlanUrl(paid.id, cycle)}
          className="mt-1 flex min-h-11 items-center justify-center text-small font-medium text-accent underline-offset-4 hover:underline"
          data-testid={`link-plan-trial-${plan.id}`}
        >
          {t["marketing.pricingOrStartTrial"]}
        </Link>
      </>
    ) : paid ? (
      <Button asChild variant={featured ? "default" : "outline"} className="h-10 w-full">
        <Link href={signupPlanUrl(paid.id, cycle)} data-testid={`button-plan-${plan.id}`}>
          {t["marketing.startFreeTrial"]}
        </Link>
      </Button>
    ) : null;

  const extra = plan.bulletKeys.length > 4;

  return (
    <article
      className={cn(
        "plan-card flex h-full flex-col rounded-2xl",
        compact ? "p-5" : "p-6",
        featured
          ? "bg-surface-inverse text-surface-inverse-foreground dark:bg-neutral-800 dark:ring-1 dark:ring-brand-500"
          : "border border-border bg-card text-card-foreground",
        className
      )}
      data-featured={featured ? "true" : undefined}
      data-testid={`card-plan-${plan.id}`}
    >
      {/* Every card reserves the caption row so names and prices align across the row. */}
      {showFeaturedCaption && (
        <p
          className={cn(
            "mb-2 min-h-4 text-caption font-semibold uppercase tracking-[0.08em] text-brand-300 rtl:normal-case rtl:tracking-normal",
            !featured && "max-[719px]:hidden"
          )}
          aria-hidden={featured ? undefined : true}
        >
          {featured ? t["marketing.pricingMostPopular"] : null}
        </p>
      )}
      <Heading className="text-[0.9375rem] font-semibold leading-[1.375rem]">{name}</Heading>
      <p
        className={cn(
          "mt-1 line-clamp-2 min-h-10 text-small",
          featured ? "text-surface-inverse-muted" : "text-muted-foreground"
        )}
      >
        {t[planAudienceKey(plan.id)]}
      </p>
      {price === null ? (
        // Practice: an assisted sale. No figure is published, so none is shown or invented.
        <p
          className={cn(
            "mk-tier__price font-semibold",
            compact ? "mt-3 text-[1.25rem] leading-[2.25rem]" : "mt-4 text-[1.75rem] leading-[3rem]"
          )}
          data-testid={`price-quote-${plan.id}`}
        >
          <span className={cn(!featured && "text-card-foreground")}>
            {t["marketing.pricingCustomQuote"]}
          </span>
        </p>
      ) : (
        <PlanPrice
          amount={price}
          inverse={featured}
          cycle={displayCycle(plan, cycle)}
          from={plan.priceFrom}
          compact={compact}
          className={compact ? "mt-3" : "mt-4"}
        />
      )}
      <p
        className={cn(
          "mk-tier__billed mt-1 min-h-4 text-caption",
          featured ? "text-surface-inverse-muted" : "text-muted-foreground"
        )}
        data-testid={`billed-${plan.id}`}
      >
        {paid
          ? cycle === "yearly" && yearlySaving(paid) <= 0
            ? // No saving to claim: state the billing cycle and the annual total plainly.
              formatMessage(t["marketing.prBilledYearly"], {
                amount: formatMoneyText(planPrice(paid, "yearly"), "AED", locale, {
                  fractionDigits: 0,
                }),
              })
            : formatMessage(
                t[cycle === "yearly" ? "marketing.prYearlySaves" : "marketing.prOrYearly"],
                {
                  amount: formatMoneyText(
                    cycle === "yearly" ? yearlySaving(paid) : planPrice(paid, "yearly"),
                    "AED",
                    locale,
                    { fractionDigits: 0 }
                  ),
                }
              )
          : plan.priceFrom
            ? t["marketing.pricingManagedNote"]
            : t["marketing.pricingQuoteNote"]}
      </p>
      <div className={compact ? "mt-auto pt-4" : "mt-5"}>{action ?? defaultAction}</div>
      {compact ? null : (
        <>
          <hr
            className={cn(
              "my-5 border-t",
              featured ? "border-surface-inverse-border" : "border-border"
            )}
          />
          <p
            className={cn(
              "text-caption font-medium",
              featured ? "text-surface-inverse-muted" : "text-muted-foreground"
            )}
          >
            {t[plan.inheritsKey ?? "marketing.prIncludes"]}
          </p>
          <ul className="mt-3 space-y-2.5 text-small">
            {plan.bulletKeys.map((key, i) => (
              <li
                key={key}
                className={cn("flex items-start gap-2.5", i >= 4 && !expanded && "max-sm:hidden")}
              >
                <Check
                  aria-hidden="true"
                  className={cn(
                    "mt-0.5 h-4 w-4 flex-none",
                    featured ? "text-brand-300" : "text-brand-600 dark:text-brand-400"
                  )}
                />
                <span>{t[key]}</span>
              </li>
            ))}
          </ul>
          {extra && !expanded ? (
            <button
              type="button"
              className={cn(
                "mt-3 min-h-11 self-start text-small font-medium underline-offset-4 hover:underline sm:hidden",
                featured ? "text-brand-300" : "text-accent"
              )}
              onClick={() => setExpanded(true)}
            >
              {t["marketing.prShowAll"]}
            </button>
          ) : null}
        </>
      )}
    </article>
  );
}

/**
 * The E-invoicing package card: annual only, for companies that keep their existing accounting
 * software. Marketed as unlimited e-invoices (no figure for volume anywhere). `action` replaces the
 * default contact link.
 */
export function EInvoicePackageCard(props: EInvoicePackageCardProps) {
  const status = usePriceBookStatus();
  if (status === "ready") return <EInvoicePackageCardView {...props} />;
  return status === "failed" ? (
    <PricesUnavailable className={props.className} />
  ) : (
    <PricesPending
      className={cn(
        "rounded-2xl",
        props.compact ? "min-h-[14rem] md:min-h-[15rem]" : "min-h-[30rem] md:min-h-[34rem]",
        props.className
      )}
    />
  );
}

interface EInvoicePackageCardProps {
  action?: ReactNode;
  className?: string;
  compact?: boolean;
  headingLevel?: "h2" | "h3" | "h4";
}

function EInvoicePackageCardView({
  action,
  className,
  compact,
  headingLevel = "h3",
}: EInvoicePackageCardProps) {
  const { t } = useTranslation();
  const Heading = headingLevel;
  const name = t["marketing.prPlan_einvoice"];
  return (
    <article
      className={cn(
        "plan-card flex h-full flex-col rounded-2xl border border-border bg-card text-card-foreground",
        compact ? "p-5" : "p-6",
        className
      )}
      data-testid="card-plan-einvoice"
    >
      <Heading className="text-[0.9375rem] font-semibold leading-[1.375rem]">{name}</Heading>
      <p
        className={cn("mt-1 text-small text-muted-foreground", compact && "line-clamp-2 min-h-10")}
      >
        {t["marketing.prAudience_einvoice"]}
      </p>
      <PlanPrice
        amount={EINVOICE_PACKAGE.yearlyPrice}
        cycle="yearly"
        compact={compact}
        className={compact ? "mt-3" : "mt-4"}
      />
      <p className="mt-1 text-caption text-muted-foreground" data-testid="billed-einvoice">
        {t["marketing.pricingEinvoiceNote"]}
      </p>
      <div className={compact ? "mt-auto pt-4" : "mt-5"}>
        {action ?? (
          <Button asChild variant="outline" className="h-10 w-full">
            <a href={planContactHref(name)} data-testid="button-plan-einvoice">
              {t["marketing.pricingEinvoiceCta"]}
            </a>
          </Button>
        )}
      </div>
      {compact ? null : (
        <ul className="mt-5 space-y-2.5 text-small">
          {EINVOICE_PACKAGE.bulletKeys.map((key) => (
            <li key={key} className="flex items-start gap-2.5">
              <Check
                aria-hidden="true"
                className="mt-0.5 h-4 w-4 flex-none text-brand-600 dark:text-brand-400"
              />
              <span>{t[key]}</span>
            </li>
          ))}
        </ul>
      )}
    </article>
  );
}
