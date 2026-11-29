import { useState } from "react";
import { Link } from "wouter";
import {
  ArrowRight,
  BookOpenCheck,
  Boxes,
  Check,
  ChevronDown,
  Coins,
  FileCheck2,
  FileDown,
  FileText,
  Landmark,
  Languages,
  Repeat,
  Scale,
  Sparkles,
  Users,
  type LucideIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { formatMessage, useTranslation } from "@/lib/i18n";
import { MarketingLayout } from "@/components/marketing/MarketingLayout";
import { ClosingCta, FaqSection, SectionHeading } from "@/components/marketing/Sections";
import { PlanCard } from "@/components/marketing/PlanCard";
import { Segmented } from "@/components/marketing/Segmented";
import {
  BILLING_CYCLES,
  COMPARE_GROUPS,
  EVERY_PLAN,
  PLANS,
  YEARLY_SAVE_PERCENT,
  planNameKey,
  planPrice,
  type BillingCycle,
  type Cell,
  type CompareRow,
  type PlanId,
} from "@/components/marketing/plans";
import { formatAmountDigits, formatMoneyText } from "@/lib/format-money";
import { signupPlanUrl } from "@/components/auth/signup-plan";
import { planContactHref } from "@/lib/planContact";
import { TRIAL_LIMITS } from "@shared/plans";

/*
 * /pricing (WP-B, spec 3.1): the same header, section heading, card and closing band as the
 * landing page. Seven sections: header band with the billing control, plan row, what every
 * plan includes, compare plans (sticky header; a plan picker on phones), the accountant band,
 * questions, closing CTA. Plan data and prices: components/marketing/plans.ts. Trial terms:
 * shared/trial.ts through the marketing catalog.
 */

const CYCLE_LABEL: Record<BillingCycle, string> = {
  monthly: "marketing.prCycleMonthly",
  yearly: "marketing.prCycleYearly",
};

const EVERY_ICON: Record<(typeof EVERY_PLAN)[number]["id"], LucideIcon> = {
  users: Users,
  currency: Coins,
  recurring: Repeat,
  inventory: Boxes,
  einvoice: FileCheck2,
  ai: Sparkles,
  invoices: FileText,
  vat: Landmark,
  ledger: BookOpenCheck,
  bilingual: Languages,
  bank: Scale,
  exports: FileDown,
};

const PLAN_IDS = PLANS.map((p) => p.id);

function CellValue({ cell, unit }: { cell: Cell; unit?: CompareRow["unit"] }) {
  const { t } = useTranslation();
  if (cell === true) {
    return (
      <span className="mk-ptable__yes">
        <Check aria-hidden="true" />
        <span className="sr-only">{t["marketing.prIncluded"]}</span>
      </span>
    );
  }
  if (cell === false) {
    return (
      <span className="mk-ptable__no">
        <span aria-hidden="true">{"–"}</span>
        <span className="sr-only">{t["marketing.pricingNotIncluded"]}</span>
      </span>
    );
  }
  return (
    <span className="mk-ptable__val">
      {typeof cell === "number"
        ? unit === "gb"
          ? formatMessage(t["marketing.prValGb"], { n: formatAmountDigits(cell, 0) })
          : formatAmountDigits(cell, 0)
        : t[cell]}
    </span>
  );
}

function PriceShort({ id, cycle }: { id: PlanId; cycle: BillingCycle }) {
  const { t, locale } = useTranslation();
  const plan = PLANS.find((p) => p.id === id)!;
  const price = planPrice(plan, cycle);
  return (
    <small>
      {formatMessage(
        t[cycle === "yearly" ? "marketing.prPerYearShort" : "marketing.prPerMonthShort"],
        {
          amount: formatMoneyText(price, "AED", locale, { fractionDigits: 0 }),
        }
      )}
    </small>
  );
}

function ComparePlanAction({ plan, cycle }: { plan: (typeof PLANS)[number]; cycle: BillingCycle }) {
  const { t } = useTranslation();
  return (
    <Button asChild variant="outline" size="sm" className="min-h-11 whitespace-normal text-center">
      {plan.cta === "contact" ? (
        <a href={planContactHref(t[planNameKey(plan.id)])}>{t["marketing.pricingTalkToUs"]}</a>
      ) : (
        <Link href={signupPlanUrl(plan.id, cycle)}>{t["marketing.prTryCta"]}</Link>
      )}
    </Button>
  );
}

function CompareTable({ cycle }: { cycle: BillingCycle }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(COMPARE_GROUPS.map((g) => [g.key, !!g.open]))
  );
  return (
    <table className="mk-ptable" aria-labelledby="mk-compare-title">
      <colgroup>
        <col className="mk-ptable__labelcol" />
        {PLAN_IDS.map((id) => (
          <col key={id} data-featured={id === "professional" ? "true" : undefined} />
        ))}
      </colgroup>
      <thead>
        <tr>
          <th scope="col">
            <span className="sr-only">{t["marketing.prFeature"]}</span>
          </th>
          {PLANS.map((plan) => (
            <th
              key={plan.id}
              scope="col"
              data-featured={plan.featured ? "true" : undefined}
              data-testid={`compare-head-${plan.id}`}
            >
              <span>{t[planNameKey(plan.id)]}</span>
              <PriceShort id={plan.id} cycle={cycle} />
              <ComparePlanAction plan={plan} cycle={cycle} />
            </th>
          ))}
        </tr>
      </thead>
      {COMPARE_GROUPS.map((group) => {
        const isOpen = open[group.key];
        const bodyId = `mk-compare-${group.key.replace(/\W/g, "-")}`;
        return (
          <tbody key={group.key} id={bodyId}>
            <tr className="mk-ptable__group">
              <th colSpan={PLAN_IDS.length + 1} scope="colgroup">
                <button
                  type="button"
                  aria-expanded={isOpen}
                  onClick={() => setOpen((o) => ({ ...o, [group.key]: !o[group.key] }))}
                >
                  <ChevronDown aria-hidden="true" data-open={isOpen} />
                  {t[group.key]}
                </button>
              </th>
            </tr>
            {group.rows.map((row) => (
              <tr key={row.key} hidden={!isOpen}>
                <td>
                  {t[row.key]}
                  {row.noteKey ? <small className="mk-ptable__note">{t[row.noteKey]}</small> : null}
                </td>
                {PLAN_IDS.map((id) => (
                  <td key={id} data-featured={id === "professional" ? "true" : undefined}>
                    <CellValue cell={row.cells[id]} unit={row.unit} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        );
      })}
    </table>
  );
}

/** Phones: a plan picker and one column per group, no horizontal scroll. */
function CompareList({ cycle }: { cycle: BillingCycle }) {
  const { t } = useTranslation();
  const [plan, setPlan] = useState<PlanId>("professional");
  const selectedPlan = PLANS.find((item) => item.id === plan)!;
  return (
    <div className="mk-compare-list">
      <Segmented
        className="mk-compare-list__picker min-h-[3.25rem] [&_button]:whitespace-normal"
        dense
        value={plan}
        onChange={setPlan}
        label={t["marketing.prPickPlan"]}
        options={PLANS.map((p) => ({ value: p.id, label: t[planNameKey(p.id)] }))}
      />
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <p className="text-small font-medium" aria-live="polite">
          {t[planNameKey(plan)]} <span aria-hidden="true">·</span>{" "}
          <PriceShort id={plan} cycle={cycle} />
        </p>
        <ComparePlanAction plan={selectedPlan} cycle={cycle} />
      </div>
      {COMPARE_GROUPS.map((group) => (
        <section key={group.key} className="mk-compare-list__group">
          <h3>{t[group.key]}</h3>
          <dl>
            {group.rows.map((row) => (
              <div key={row.key}>
                <dt>
                  {t[row.key]}
                  {row.noteKey ? <small>{t[row.noteKey]}</small> : null}
                </dt>
                <dd>
                  <CellValue cell={row.cells[plan]} unit={row.unit} />
                </dd>
              </div>
            ))}
          </dl>
        </section>
      ))}
    </div>
  );
}

const FAQ = [
  ["marketing.prFaqTrialQ", "marketing.prFaqTrialTopA"],
  ["marketing.prFaqAfterQ", "marketing.prFaqAfterReadOnlyA"],
  ["marketing.prFaqChangeQ", "marketing.prFaqChangeA"],
  ["marketing.prFaqBillingQ", "marketing.prFaqBillingYearlyA"],
  ["marketing.prFaqHelpQ", "marketing.prFaqHelpA"],
  ["marketing.faq7Q", "marketing.faq7A"],
] as const;

const trialCaps = {
  companies: TRIAL_LIMITS.maxCompanies,
  credits: TRIAL_LIMITS.aiCreditsPerMonth,
  storageGb: TRIAL_LIMITS.maxStorageMb / 1024,
};

export default function Pricing() {
  const { t } = useTranslation();
  const [cycle, setCycle] = useState<BillingCycle>("monthly");
  // Professional first on phones (CSS order), equal-height row from tablet up.

  return (
    <MarketingLayout
      titleKey="marketing.seoPricingTitle"
      descriptionKey="marketing.seoPricingDescription"
    >
      {/* 1 · Header band */}
      <header className="mk-section mk-prhead" aria-labelledby="mk-pricing-h1">
        <div className="mk-container mk-prhead__grid">
          <div>
            <p className="mk-eyebrow">{t["marketing.pricingEyebrow"]}</p>
            <h1 id="mk-pricing-h1" className="mk-h2 mk-prhead__title">
              {t["marketing.prTitle"]}
            </h1>
            <p className="mk-lead">{formatMessage(t["marketing.prBodyTrial"], trialCaps)}</p>
          </div>
          <div className="mk-prhead__billing">
            <Segmented
              className="min-h-[3.25rem]"
              value={cycle}
              onChange={setCycle}
              label={t["marketing.pricingBillingPeriod"]}
              testId="billing-cycle"
              optionTestId={(c) => `billing-cycle-${c}`}
              options={BILLING_CYCLES.map((c) => ({ value: c, label: t[CYCLE_LABEL[c]] }))}
            />
            <p className="mk-caption">
              {formatMessage(t["marketing.prYearlyNote"], { percent: YEARLY_SAVE_PERCENT })}
            </p>
          </div>
        </div>
      </header>

      {/* 2 · Plan row */}
      <section className="mk-prplans" aria-label={t["marketing.prPlansLabel"]}>
        <div className="mk-container">
          <div className="mk-prplans__row">
            {PLANS.map((plan) => (
              <PlanCard key={plan.id} plan={plan} cycle={cycle} showFeaturedCaption={false} />
            ))}
          </div>
          <p className="mk-prplans__terms">
            <span data-testid="trial-claim">{t["marketing.trialClaim"]}</span>
            <span aria-hidden="true">{" · "}</span>
            <span>{t["marketing.prVatIncluded"]}</span>
            <span aria-hidden="true">{" · "}</span>
            <span>{t["marketing.pricingPricingInAed"]}</span>
          </p>
        </div>
      </section>

      {/* 3 · What every plan includes */}
      <section className="mk-section mk-section--tight" aria-labelledby="mk-every-title">
        <div className="mk-container mk-split">
          <SectionHeading
            id="mk-every-title"
            eyebrow={t["marketing.prEveryEyebrow"]}
            title={t["marketing.prEveryTitle"]}
          />
          <ul className="mk-cells">
            {EVERY_PLAN.map((item) => {
              const Icon = EVERY_ICON[item.id];
              return (
                <li key={item.id}>
                  <Icon aria-hidden="true" />
                  <h3>{t[item.title]}</h3>
                  <p>{t[item.body]}</p>
                </li>
              );
            })}
          </ul>
        </div>
      </section>

      {/* 4 · Compare plans */}
      <section
        id="compare"
        className="mk-section mk-section--sunken"
        aria-labelledby="mk-compare-title"
      >
        <div className="mk-container">
          <SectionHeading id="mk-compare-title" title={t["marketing.prCompareTitle"]} />
          <div className="mk-compare">
            <CompareTable cycle={cycle} />
          </div>
          <CompareList cycle={cycle} />
        </div>
      </section>

      {/* 5 · Accountant band */}
      <section className="mk-section mk-section--tight mk-band" aria-labelledby="mk-acct-title">
        <div className="mk-container mk-acct">
          <div>
            <h2 id="mk-acct-title" className="mk-h2">
              {t["marketing.prAcctTitle"]}
            </h2>
            <p className="mk-lead">{t["marketing.prAcctBody"]}</p>
          </div>
          <Button asChild variant="outline" size="lg" className="mk-on-band">
            <Link href="/services" data-testid="link-accounting-services">
              {t["marketing.prAcctCta"]}
              <ArrowRight className="mk-flip" aria-hidden="true" />
            </Link>
          </Button>
        </div>
      </section>

      {/* 6 · Questions */}
      <FaqSection
        id="mk-pfaq-title"
        eyebrow={t["marketing.faqEyebrow"]}
        title={t["marketing.prFaqTitle"]}
        items={FAQ.map(([q, a]) => ({ q: t[q], a: formatMessage(t[a], trialCaps) }))}
      />

      {/* 7 · Closing CTA (the landing's) */}
      <ClosingCta />
    </MarketingLayout>
  );
}
