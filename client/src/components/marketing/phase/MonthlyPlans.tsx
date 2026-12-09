import { Check } from "lucide-react";
import { isPaidPlanId } from "@shared/plans";
import { useTranslation } from "@/lib/i18n";
import { EInvoicePackageCard, PlanCard } from "../PlanCard";
import { PAID_PLANS, PLANS, type BillingCycle } from "../plans";
import "./home/pricing.css";

const SECONDARY_PLANS = PLANS.filter((plan) => !isPaidPlanId(plan.id));

/**
 * Self-serve plans (Starter, Professional, Enterprise) as the main row, followed by a compact
 * secondary strip for Practice, Ticked + Finance Team and standalone E-invoicing.
 */
export default function MonthlyPlans({ cycle = "monthly" }: { cycle?: BillingCycle }) {
  const { t } = useTranslation();
  return (
    <>
      <div
        className="col-span-full grid grid-cols-1 items-stretch gap-4 md:grid-cols-3 md:gap-6"
        data-testid="pricing-main-plans"
      >
        {PAID_PLANS.map((plan) => (
          <div
            key={plan.id}
            className="mz-price-slot"
            data-featured={plan.featured ? "true" : undefined}
          >
            <span className="mz-badge mz-price-badge" data-testid={`badge-einvoicing-${plan.id}`}>
              <Check aria-hidden="true" size={14} />
              {t["marketing.hxPriceBadge"]}
            </span>
            <PlanCard plan={plan} cycle={cycle} headingLevel="h3" showFeaturedCaption={false} />
          </div>
        ))}
      </div>
      <div
        className="col-span-full mt-2 border-t border-border/80 pt-6"
        data-testid="pricing-secondary-plans"
      >
        <h3 className="mz-eyebrow">{t["marketing.hxPriceSecondaryTitle"]}</h3>
        <div className="grid grid-cols-1 items-stretch gap-3 md:grid-cols-3 md:gap-4">
          {SECONDARY_PLANS.map((plan) => (
            <PlanCard
              key={plan.id}
              plan={plan}
              cycle={cycle}
              compact
              headingLevel="h4"
              showFeaturedCaption={false}
            />
          ))}
          <EInvoicePackageCard compact headingLevel="h4" />
        </div>
      </div>
    </>
  );
}
