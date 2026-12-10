import { WhenPriced } from "@/components/billing/PricesUnavailable";
import { useState } from "react";
import { ArrowRight, ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Segmented } from "../../Segmented";
import { formatMessage, useTranslation } from "@/lib/i18n";
import { formatAmountDigits, formatMoneyText } from "@/lib/format-money";
import { TRIAL_LIMITS } from "@shared/plans";
import {
  BILLING_CYCLES,
  COMPARE_GROUPS,
  PLANS,
  yearlySavePercent,
  displayCycle,
  displayPrice,
  planNameKey,
  type BillingCycle,
  type Cell,
  type CompareGroup,
  type CompareRow,
} from "../../plans";
import { Faq } from "../home/Faq";
import { SwitchStrip } from "../home/SwitchStrip";
import { PlanCards } from "../home/PricingSection";
import { SectionHead } from "../home/SectionHead";
import { useMarketingText, type MarketingKey } from "../home/text";
import type { LegacySectionProps } from "../home/types";
import "../home/pricing.css";

/** `marketing.prRowCompanies` -> `prRowCompanies` (the catalog keys in plans.ts carry the prefix). */
const keyOf = (catalogKey: string) => catalogKey.replace(/^marketing\./, "") as MarketingKey;

/**
 * Rows of the matrix: the shared plan comparison (components/marketing/plans.ts, itself built from
 * shared/plans.ts, so gates and limits are the server's), with e-invoicing first because it is
 * the one row that is included on every plan.
 */
const MATRIX_GROUPS: readonly CompareGroup[] = [
  {
    key: "marketing.prEveryEyebrow",
    rows: [
      {
        key: "marketing.prEveryEinvoiceTitle",
        cells: Object.fromEntries(PLANS.map((plan) => [plan.id, true])) as CompareRow["cells"],
      },
    ],
  },
  ...COMPARE_GROUPS,
];

function MatrixCell({
  cell,
  unit,
  locale,
}: Pick<CompareRow, "unit"> & {
  cell: Cell;
  locale: LegacySectionProps["locale"];
}) {
  const text = useMarketingText(locale);
  if (cell === true) {
    return (
      <span className="mz-price-yes">
        <span aria-hidden="true">{"✓"}</span>
        <span className="sr-only">{text("prIncluded")}</span>
      </span>
    );
  }
  if (cell === false) {
    return (
      <span className="mz-price-no">
        <span aria-hidden="true">{"–"}</span>
        <span className="sr-only">{text("pricingNotIncluded")}</span>
      </span>
    );
  }
  if (typeof cell === "number") {
    return (
      <span>
        {unit === "gb"
          ? text("prValGb", { n: formatAmountDigits(cell, 0) })
          : formatAmountDigits(cell, 0)}
      </span>
    );
  }
  return <span>{text(keyOf(cell))}</span>;
}

interface FeatureMatrixProps extends Pick<LegacySectionProps, "locale"> {
  cycle?: BillingCycle;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

/** Plans by feature, from the real entitlements, collapsed behind a toggle by default. */
function FeatureMatrixView({ locale, cycle = "monthly", open, onOpenChange }: FeatureMatrixProps) {
  const text = useMarketingText(locale);
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const isOpen = open ?? uncontrolledOpen;
  const setIsOpen = (next: boolean) => {
    if (open === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };
  return (
    <section
      id="compare"
      data-testid="section-plan-matrix"
      className={cn("mz-band mz-band--sand mz-price-matrix-band", !isOpen && "mz-band--tight")}
    >
      {/* `/pricing#compare` was always this matrix; `#plan-matrix` is the newer alias for it. */}
      <span id="plan-matrix" className="mz-price-anchor" aria-hidden="true" />
      <div className="phase-wrap">
        <div className="flex justify-center">
          <Button
            type="button"
            variant="outline"
            className="min-h-11 gap-2 rounded-xl px-5 font-semibold"
            aria-expanded={isOpen}
            aria-controls="plan-matrix-panel"
            data-testid="toggle-plan-matrix"
            onClick={() => setIsOpen(!isOpen)}
          >
            {text("hxPriceCompareAllFeatures")}
            <ChevronDown
              aria-hidden="true"
              className={cn(
                "h-4 w-4 transition-transform duration-200 motion-reduce:transition-none",
                isOpen && "rotate-180"
              )}
            />
          </Button>
        </div>
        <div id="plan-matrix-panel" hidden={!isOpen} className="mt-8">
          {isOpen ? (
            <>
              <SectionHead title={text("hxPriceMatrixTitle")} lead={text("hxPriceMatrixLead")} />
              <div
                className="mz-price-matrix-scroll"
                tabIndex={0}
                role="region"
                aria-label={text("hxPriceMatrixCaption")}
              >
                <table className="mz-price-matrix" data-testid="plan-matrix">
                  <caption>{text("hxPriceMatrixCaption")}</caption>
                  <thead>
                    <tr>
                      <th scope="col">{text("hxPriceMatrixFeature")}</th>
                      {PLANS.map((plan) => (
                        <th
                          key={plan.id}
                          scope="col"
                          data-plan={plan.id}
                          data-featured={plan.featured ? "true" : undefined}
                        >
                          {text(keyOf(planNameKey(plan.id)))}
                          <small data-testid={`matrix-price-${plan.id}`}>
                            {displayPrice(plan, cycle) === null
                              ? text("pricingCustomQuote")
                              : text(
                                  displayCycle(plan, cycle) === "yearly"
                                    ? "prPerYearShort"
                                    : "prPerMonthShort",
                                  {
                                    amount: formatMoneyText(
                                      displayPrice(plan, cycle) ?? 0,
                                      "AED",
                                      locale,
                                      { fractionDigits: 0 }
                                    ),
                                  }
                                )}
                          </small>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  {MATRIX_GROUPS.map((group) => (
                    <tbody key={group.key}>
                      <tr className="mz-price-group">
                        <th scope="rowgroup" colSpan={PLANS.length + 1}>
                          {text(keyOf(group.key))}
                        </th>
                      </tr>
                      {group.rows.map((row) => (
                        <tr key={row.key} data-row={row.key}>
                          <th scope="row">
                            {text(keyOf(row.key))}
                            {row.noteKey ? <small>{text(keyOf(row.noteKey))}</small> : null}
                          </th>
                          {PLANS.map((plan) => (
                            <td key={plan.id} data-featured={plan.featured ? "true" : undefined}>
                              <MatrixCell
                                cell={row.cells[plan.id]}
                                unit={row.unit}
                                locale={locale}
                              />
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  ))}
                </table>
              </div>
            </>
          ) : null}
        </div>
      </div>
    </section>
  );
}

/** Prices come from the live price book: until it loads the unavailable state shows instead. */
export function FeatureMatrix(props: FeatureMatrixProps) {
  return (
    <WhenPriced
      placeholderClassName={
        props.open ? "min-h-[96rem] md:min-h-[88rem]" : "min-h-[7rem] md:min-h-[11rem]"
      }
    >
      {() => <FeatureMatrixView {...props} />}
    </WhenPriced>
  );
}

const CYCLE_LABEL: Record<BillingCycle, string> = {
  monthly: "marketing.prCycleMonthly",
  yearly: "marketing.prCycleYearly",
};

export function PricingLead({
  locale,
  fallback,
}: Pick<LegacySectionProps, "locale"> & {
  fallback: string;
}) {
  const text = useMarketingText(locale);
  const lead = text("prBodyTrial", {
    companies: TRIAL_LIMITS.maxCompanies,
    credits: TRIAL_LIMITS.aiCreditsPerMonth,
    storageGb: TRIAL_LIMITS.maxStorageMb / 1024,
  });
  return <p className="phase-lead">{lead || fallback}</p>;
}

/** Body of /en/pricing and /ar/pricing; the page wrapper renders the h1. */
export function PricingPage({ base, locale, tr }: LegacySectionProps) {
  const text = useMarketingText(locale);
  const { t } = useTranslation();
  const [cycle, setCycle] = useState<BillingCycle>("monthly");
  const [matrixOpen, setMatrixOpen] = useState(() => {
    if (typeof window === "undefined") return false;
    const hash = window.location.hash;
    return hash === "#compare" || hash === "#plan-matrix";
  });
  return (
    <div className="mz-price-page" data-testid="pricing-page">
      <section
        id="pricing"
        data-testid="section-pricing"
        className="mz-band mz-band--light mz-price"
      >
        <div className="phase-wrap">
          <SectionHead title={text("hxPriceTitle")} lead={text("hxPriceLead")} />
          <div className="mz-price-cycle">
            <Segmented
              value={cycle}
              onChange={setCycle}
              label={t["marketing.pricingBillingPeriod"]}
              testId="billing-cycle"
              optionTestId={(c) => `billing-cycle-${c}`}
              options={BILLING_CYCLES.map((c) => ({ value: c, label: t[CYCLE_LABEL[c]] }))}
            />
            <p className="mz-price-note" data-testid="billing-cycle-note">
              <WhenPriced
                failedFallback={null}
                fallback={
                  <span
                    aria-busy="true"
                    className="inline-block min-h-[1.5rem] w-48 align-middle rounded bg-muted/40 animate-pulse motion-reduce:animate-none md:min-h-[1.75rem]"
                  />
                }
              >
                {() =>
                  yearlySavePercent() > 0
                    ? formatMessage(t["marketing.prYearlyNote"], { percent: yearlySavePercent() })
                    : null
                }
              </WhenPriced>
            </p>
          </div>
          <PlanCards
            base={base}
            locale={locale}
            tr={tr}
            immediate
            cycle={cycle}
            compareLink={false}
          />
          <p className="mz-price-note mz-price-readonly" data-testid="price-readonly">
            {text("hxPriceReadOnly")}
          </p>
          <p className="mz-price-links">
            <a
              className="phase-textlink"
              href={`${base}/pricing#plan-matrix`}
              data-testid="link-price-matrix"
              onClick={() => setMatrixOpen(true)}
            >
              {text("hxPriceFullComparison")} <ArrowRight aria-hidden="true" />
            </a>
          </p>
        </div>
      </section>
      <FeatureMatrix locale={locale} cycle={cycle} open={matrixOpen} onOpenChange={setMatrixOpen} />
      <SwitchStrip base={base} locale={locale} />
      <Faq base={base} locale={locale} tr={tr} variant="pricing" />
    </div>
  );
}
