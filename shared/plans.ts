/*
 * The one plan module (WQ7). Every surface that names a plan, a price, a feature gate or a limit
 * reads this file: the public pricing page and the landing strip (client/src/components/marketing/
 * plans.ts re-exports from here), the in-app subscription page, the server gates
 * (server/middleware/featureGate.ts), GET /api/billing/plans and the Stripe price-id map.
 *
 * Owner decisions (2026-11-18, prices revised 2026-11-28, packages revised for A1):
 *   - five packages: Free, Starter, Professional, Enterprise, Practice. E-invoicing (preparing the
 *     XML) is in all five. Every package has workflow access; the free accounting allowance,
 *     regulated network usage, company activation and customer charges are separate concepts;
 *   - Free allows 20 accounting invoices per Dubai month (FREE_INVOICES_PER_MONTH);
 *   - Starter, Professional and Enterprise are self-serve and billed monthly or yearly, each with
 *     its own explicit price (yearly is not a formula); no quarterly;
 *   - Practice is an assisted sale with a quote NR configures per firm: it has NO published price,
 *     no Stripe price and no checkout; only an NR admin assigns it. Buying it never grants a role,
 *     a company or firm access (access comes only from company_users / firm staff rows);
 *   - a 14-day free trial of the top plan, no card (shared/trial.ts); then the Free package
 *     applies unless a paid plan is active;
 *   - plan limits are enforced: a module the plan does not include is read-only (its data stays
 *     readable, nothing is deleted).
 *
 * The stored `subscriptions.plan_id` for a company without a paid plan is "free" (NO_PLAN_ID =
 * FREE_PLAN_ID): trial first, then the Free package. Nothing here invents a retail price for
 * regulated e-invoice network usage; that is quoted, not listed.
 */
import { TRIAL_DAYS, trialEndDate } from "./trial";

/** Self-serve paid plans: the ones with a published price and a Stripe checkout. */
export const PAID_PLAN_IDS = ["starter", "professional", "enterprise"] as const;
export type PaidPlanId = (typeof PAID_PLAN_IDS)[number];

/** Every package, lowest to highest. Free is the default; Practice is an assisted sale. */
export const PLAN_IDS = ["free", "starter", "professional", "enterprise", "practice"] as const;
export type PlanId = (typeof PLAN_IDS)[number];

/** Stored plan id of a company without a paid plan: its trial, then the Free package. */
export const FREE_PLAN_ID = "free";
export const NO_PLAN_ID = FREE_PLAN_ID;
/** Practice: assisted sale, quote on request, assigned by an NR admin only. */
export const PRACTICE_PLAN_ID = "practice";

/** Free accounting invoices per Dubai calendar month (owner decision, A1). */
export const FREE_INVOICES_PER_MONTH = 20;
/** The trial runs on the top plan. */
export const TOP_PLAN_ID: PaidPlanId = "enterprise";

export type BillingCycle = "monthly" | "yearly";
export const BILLING_CYCLES: readonly BillingCycle[] = ["monthly", "yearly"];
export const PLAN_CURRENCY = "AED";

/**
 * Feature flags. `bookkeeping` is the core (sales, purchases, banking, ledger, VAT, inventory)
 * that every package includes (Free caps the invoice count, not the module). `einvoicing` is
 * preparing and validating e-invoice XML: every package has it. The rest are the modules plans
 * differ on, plus the all-plan modules older route-level gates still name.
 */
export const PLAN_FEATURES = [
  "bookkeeping",
  "einvoicing",
  "quotes",
  "creditNotes",
  "invoiceTemplates",
  "bankImport",
  "invoicePayment",
  "recurringInvoices",
  "multiCurrency",
  "advancedReports",
  "purchaseOrders",
  "costCenters",
  "budgets",
  "monthEnd",
  "fixedAssets",
  "expenseClaims",
  "bulkOps",
  "customerPortal",
  "corporateTax",
  "payroll",
  "aiAssistant",
  "apiAccess",
  "webhooks",
] as const;
export type PlanFeature = (typeof PLAN_FEATURES)[number];

/** Lowest plan that includes each feature (every higher plan includes it too). */
export const FEATURE_MIN_PLAN: Record<PlanFeature, PlanId> = {
  bookkeeping: "free",
  einvoicing: "free",
  quotes: "starter",
  creditNotes: "starter",
  invoiceTemplates: "starter",
  bankImport: "starter",
  invoicePayment: "starter",
  recurringInvoices: "starter",
  multiCurrency: "starter",
  advancedReports: "starter",
  purchaseOrders: "professional",
  costCenters: "professional",
  budgets: "professional",
  monthEnd: "professional",
  fixedAssets: "professional",
  expenseClaims: "professional",
  bulkOps: "professional",
  customerPortal: "professional",
  corporateTax: "professional",
  payroll: "professional",
  aiAssistant: "professional",
  apiAccess: "enterprise",
  webhooks: "enterprise",
};

/** -1 = unlimited. */
export interface PlanLimits {
  maxUsers: number;
  /** Companies a user may own (the best plan across the companies they own). */
  maxCompanies: number;
  maxInvoicesPerMonth: number;
  maxReceiptsPerMonth: number;
  aiCreditsPerMonth: number;
  maxStorageMb: number;
}

export const UNLIMITED = -1;

export interface PlanDefinition {
  id: PaidPlanId;
  /** Price per month in AED when billed monthly (VAT included). */
  monthlyPrice: number;
  featured?: boolean;
  /** "trial" opens a workspace (/register); "contact" writes to us. */
  cta: "trial" | "contact";
  limits: PlanLimits;
}

/**
 * THE PRICES (AED, VAT included): the one place to change when the owner approves new prices.
 * Every surface reads it: /pricing, the landing strip, Settings › Billing, GET /api/billing/plans
 * and the Stripe amounts (tests/unit/wq7-stripe-plan-map.test.ts, tests/unit/trial-pricing.test.ts
 * and tests/db/step3-price-editor-removed.test.ts). Owner-approved 2026-11-28 (year-one brief):
 * 49 / 129 / 299 monthly and 468 / 1,188 / 2,988 yearly (12 × 39 / 99 / 249). Yearly is stored
 * explicitly, never derived from the monthly price. A Free plan is pending a separate owner
 * decision.
 */
// prettier-ignore
export const PLAN_MONTHLY_PRICES: Record<PaidPlanId, number> = { starter: 49, professional: 129, enterprise: 299 };
// prettier-ignore
export const PLAN_YEARLY_PRICES: Record<PaidPlanId, number> = { starter: 468, professional: 1188, enterprise: 2988 };

export const PLAN_DEFINITIONS: readonly PlanDefinition[] = [
  {
    id: "starter",
    monthlyPrice: PLAN_MONTHLY_PRICES.starter,
    cta: "trial",
    limits: {
      maxUsers: UNLIMITED,
      maxCompanies: 1,
      maxInvoicesPerMonth: 200,
      maxReceiptsPerMonth: 200,
      aiCreditsPerMonth: 50,
      maxStorageMb: 5120,
    },
  },
  {
    id: "professional",
    monthlyPrice: PLAN_MONTHLY_PRICES.professional,
    featured: true,
    cta: "trial",
    limits: {
      maxUsers: UNLIMITED,
      maxCompanies: 3,
      maxInvoicesPerMonth: UNLIMITED,
      maxReceiptsPerMonth: UNLIMITED,
      aiCreditsPerMonth: 500,
      maxStorageMb: 25600,
    },
  },
  {
    id: "enterprise",
    monthlyPrice: PLAN_MONTHLY_PRICES.enterprise,
    cta: "contact",
    limits: {
      maxUsers: UNLIMITED,
      maxCompanies: UNLIMITED,
      maxInvoicesPerMonth: UNLIMITED,
      maxReceiptsPerMonth: UNLIMITED,
      aiCreditsPerMonth: UNLIMITED,
      maxStorageMb: UNLIMITED,
    },
  },
];

/** A package as the catalog shows it, including the two that are not self-serve paid plans. */
export interface PackageDefinition {
  id: PlanId;
  /** Monthly price in AED; 0 for Free; null for Practice (quote on request, no published price). */
  monthlyPrice: number | null;
  /** Yearly total in AED; 0 for Free; null for Practice. */
  yearlyPrice: number | null;
  featured?: boolean;
  /** register = open a Free workspace, trial = start the trial, contact / quote = talk to NR. */
  cta: "register" | "trial" | "contact" | "quote";
  /** Practice only: priced by a configurable quote. */
  quote: boolean;
  limits: PlanLimits;
}

/**
 * Free: the 14-day trial ends here instead of in a lock. 20 accounting invoices per Dubai month
 * (FREE_INVOICES_PER_MONTH). Receipts, AI and storage carry the legacy Free caps (20 / 10 credits
 * / 1 GB, the same as ensureFreeSubscription and the trial storage cap) so nothing unbounded costs
 * NR money; the owner may revise them here.
 */
export const FREE_LIMITS: PlanLimits = {
  maxUsers: UNLIMITED,
  maxCompanies: 1,
  maxInvoicesPerMonth: FREE_INVOICES_PER_MONTH,
  maxReceiptsPerMonth: 20,
  aiCreditsPerMonth: 10,
  maxStorageMb: 1024,
};

/** Practice: the Enterprise feature set and limits; the commercial terms are a quote. */
export const PRACTICE_LIMITS: PlanLimits = {
  maxUsers: UNLIMITED,
  maxCompanies: UNLIMITED,
  maxInvoicesPerMonth: UNLIMITED,
  maxReceiptsPerMonth: UNLIMITED,
  aiCreditsPerMonth: UNLIMITED,
  maxStorageMb: UNLIMITED,
};

export const FREE_PLAN_DEFINITION: PackageDefinition = {
  id: "free",
  monthlyPrice: 0,
  yearlyPrice: 0,
  cta: "register",
  quote: false,
  limits: FREE_LIMITS,
};

export const PRACTICE_PLAN_DEFINITION: PackageDefinition = {
  id: "practice",
  monthlyPrice: null,
  yearlyPrice: null,
  cta: "quote",
  quote: true,
  limits: PRACTICE_LIMITS,
};

/** All five packages in display order (Free, Starter, Professional, Enterprise, Practice). */
export const ALL_PLAN_DEFINITIONS: readonly PackageDefinition[] = [
  FREE_PLAN_DEFINITION,
  ...PLAN_DEFINITIONS.map(
    (p): PackageDefinition => ({
      id: p.id,
      monthlyPrice: p.monthlyPrice,
      yearlyPrice: PLAN_YEARLY_PRICES[p.id],
      featured: p.featured,
      cta: p.cta,
      quote: false,
      limits: p.limits,
    })
  ),
  PRACTICE_PLAN_DEFINITION,
];

export function packageDefinition(id: PlanId): PackageDefinition {
  return ALL_PLAN_DEFINITIONS.find((p) => p.id === id)!;
}

/**
 * Price per billing period for any package: AED amount, 0 for Free, null for Practice (no
 * published price: it is quoted). The one reader for surfaces that show all five.
 */
export function packagePrice(id: PlanId, cycle: BillingCycle): number | null {
  if (id === "free") return 0;
  if (id === "practice") return null;
  return planPrice(id, cycle);
}

/**
 * The trial is the top plan's features and document limits. Three cost / abuse caps stay finite
 * during a trial (no card is taken, so unlimited AI, storage or companies would be free for
 * anyone who signs up again): AI credits, storage and companies per user.
 */
export const TRIAL_LIMITS: PlanLimits = {
  maxUsers: UNLIMITED,
  maxCompanies: 3,
  maxInvoicesPerMonth: UNLIMITED,
  maxReceiptsPerMonth: UNLIMITED,
  aiCreditsPerMonth: 100,
  maxStorageMb: 1024,
};

const ORDER: readonly PlanId[] = PLAN_IDS;

export function isPaidPlanId(id: unknown): id is PaidPlanId {
  return typeof id === "string" && (PAID_PLAN_IDS as readonly string[]).includes(id);
}

export function isPlanId(id: unknown): id is PlanId {
  return typeof id === "string" && (PLAN_IDS as readonly string[]).includes(id);
}

export function planDefinition(id: PaidPlanId): PlanDefinition {
  return PLAN_DEFINITIONS.find((p) => p.id === id)!;
}

export function planRank(id: PlanId): number {
  return ORDER.indexOf(id);
}

export function planIncludes(id: PlanId, feature: PlanFeature): boolean {
  return planRank(id) >= planRank(FEATURE_MIN_PLAN[feature]);
}

export function planFeatures(id: PlanId): Record<PlanFeature, boolean> {
  return Object.fromEntries(PLAN_FEATURES.map((f) => [f, planIncludes(id, f)])) as Record<
    PlanFeature,
    boolean
  >;
}

/** Price per billing period in AED: the month's price, or the year's explicit price. */
export function planPrice(id: PaidPlanId, cycle: BillingCycle): number {
  return cycle === "yearly" ? PLAN_YEARLY_PRICES[id] : planDefinition(id).monthlyPrice;
}

/** AED saved by paying a year up front against twelve monthly payments. */
export function yearlySavingAed(id: PaidPlanId): number {
  return planPrice(id, "monthly") * 12 - planPrice(id, "yearly");
}

/** Whole-percent yearly saving against twelve monthly payments (rounded down, so never overstated). */
export function yearlySavingPercent(id: PaidPlanId): number {
  return Math.floor((yearlySavingAed(id) / (planPrice(id, "monthly") * 12)) * 100);
}

/** The largest yearly saving across plans, for copy that does not name one plan ("up to N%"). */
export const MAX_YEARLY_SAVING_PERCENT = Math.max(...PAID_PLAN_IDS.map(yearlySavingPercent));

// ── Entitlement: what a company may do right now ─────────────────────────────────────────────

/**
 * trial  — no paid plan, inside the trial: the top plan's features (TRIAL_LIMITS caps).
 * active — on a paid plan or Practice: that plan's features and limits.
 * free   — no paid plan, trial over: the Free package (FREE_LIMITS, 20 invoices per Dubai month).
 */
export type PlanState = "trial" | "active" | "free";

export interface Entitlement {
  state: PlanState;
  /** The plan whose features apply (the top plan during the trial, "free" on Free). */
  planId: PlanId;
  features: Record<PlanFeature, boolean>;
  limits: PlanLimits;
  trialEndsAt: string | null;
}

/** Subscription statuses that keep a paid plan's entitlement (past_due keeps a grace period). */
const ENTITLED_STATUSES = new Set(["active", "trialing", "past_due"]);

export interface EntitlementInput {
  planId: string | null | undefined;
  status?: string | null;
  /** When the trial started (the subscription row's, else the company's, creation time). */
  trialStartedAt?: string | Date | null;
  /** Explicit trial end (an NR admin may extend a trial); else start + TRIAL_DAYS. */
  trialEndsAt?: string | Date | null;
}

export function trialEnd(input: EntitlementInput): Date | null {
  // The one trial-end rule (shared/trial.ts): the gate and the banners cannot disagree.
  return trialEndDate(input.trialStartedAt, input.trialEndsAt);
}

/** A stored plan id that carries its own entitlement (everything but "free"). */
function isStoredPaidTier(id: unknown): id is Exclude<PlanId, "free"> {
  return isPlanId(id) && id !== FREE_PLAN_ID;
}

/**
 * Pure entitlement rule (the server gates and the subscription API both call it). Only the stored
 * plan id and subscription status can raise an entitlement: never a URL, a query parameter, a
 * chosen-plan record or a request body.
 */
export function resolveEntitlement(input: EntitlementInput, now: Date = new Date()): Entitlement {
  const status = (input.status ?? "active").toLowerCase();
  if (isStoredPaidTier(input.planId) && ENTITLED_STATUSES.has(status)) {
    return {
      state: "active",
      planId: input.planId,
      features: planFeatures(input.planId),
      limits: { ...packageDefinition(input.planId).limits },
      trialEndsAt: null,
    };
  }
  const end = trialEnd(input);
  if (end && end.getTime() > now.getTime()) {
    return {
      state: "trial",
      planId: TOP_PLAN_ID,
      features: planFeatures(TOP_PLAN_ID),
      limits: { ...TRIAL_LIMITS },
      trialEndsAt: end.toISOString(),
    };
  }
  return {
    state: "free",
    planId: FREE_PLAN_ID,
    features: planFeatures(FREE_PLAN_ID),
    limits: { ...FREE_LIMITS },
    trialEndsAt: end ? end.toISOString() : null,
  };
}

/** Lowest plan that unlocks `feature` (the upgrade hint). */
export function requiredPlanFor(feature: PlanFeature): PlanId {
  return FEATURE_MIN_PLAN[feature];
}

/** Lowest plan whose limit for `key` is above `used` (null when no plan offers more). */
export function planWithMoreOf(key: keyof PlanLimits, used: number): PaidPlanId | null {
  for (const p of PLAN_DEFINITIONS) {
    const limit = p.limits[key];
    if (limit === UNLIMITED || limit > used) return p.id;
  }
  return null;
}

/**
 * Public JSON for GET /api/billing/plans (the pricing page renders the same values). All five
 * packages: Free is priced 0, Practice has `pricing: null` and `quote: true` (assisted sale, no
 * published price). `checkout` says whether the package can be bought online.
 */
export function publicPlanCatalog() {
  return {
    currency: PLAN_CURRENCY,
    cycles: BILLING_CYCLES,
    trial: { days: TRIAL_DAYS, planId: TOP_PLAN_ID, cardRequired: false },
    freeInvoicesPerMonth: FREE_INVOICES_PER_MONTH,
    plans: ALL_PLAN_DEFINITIONS.map((p) => ({
      id: p.id,
      featured: !!p.featured,
      quote: p.quote,
      checkout: isPaidPlanId(p.id),
      pricing:
        p.monthlyPrice === null || p.yearlyPrice === null
          ? null
          : { monthly: p.monthlyPrice, yearly: p.yearlyPrice, currency: PLAN_CURRENCY },
      features: planFeatures(p.id),
      limits: { ...p.limits },
    })),
  };
}

// ── STEP4: the plan a customer chose for after the trial ─────────────────────────────────────
//
// The choice is recorded next to the subscription and NEVER feeds the gates: the trial stays a
// planless trial of the top plan (resolveEntitlement above is unchanged), and after the trial the
// workspace is locked until the chosen plan is activated.

/** Where a recorded choice came from (the audit trail shows the funnel). */
export const PLAN_CHOICE_SOURCES = [
  "signup_default",
  "signup_picked",
  "pricing_link",
  "settings",
] as const;
export type PlanChoiceSource = (typeof PLAN_CHOICE_SOURCES)[number];
/** Sources a sign-up request may send (settings is set by the server). */
export const SIGNUP_PLAN_SOURCES = ["signup_default", "signup_picked", "pricing_link"] as const;

/** The plan preselected on the sign-up plan step (the featured, "most popular" plan). */
export const DEFAULT_SIGNUP_PLAN: PaidPlanId = "professional";
export const DEFAULT_SIGNUP_CYCLE: BillingCycle = "monthly";

export function isBillingCycle(v: unknown): v is BillingCycle {
  return v === "monthly" || v === "yearly";
}

export interface AfterTrialPlan {
  planId: PaidPlanId;
  billingCycle: BillingCycle;
  /** Price per billing period in AED (one figure for the client, the emails and the admin). */
  price: number;
}

/** The plan chosen for after the trial, or null when none (or an invalid one) is stored. */
export function afterTrialPlan(input: {
  chosenPlanId?: string | null;
  chosenBillingCycle?: string | null;
}): AfterTrialPlan | null {
  if (!isPaidPlanId(input.chosenPlanId)) return null;
  const billingCycle: BillingCycle = isBillingCycle(input.chosenBillingCycle)
    ? input.chosenBillingCycle
    : "monthly";
  return {
    planId: input.chosenPlanId,
    billingCycle,
    price: planPrice(input.chosenPlanId, billingCycle),
  };
}
