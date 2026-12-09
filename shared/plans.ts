/*
 * The one plan module (WQ7). Every surface that names a plan, a price, a feature gate or a limit
 * reads this file: the public pricing page and the landing strip (client/src/components/marketing/
 * plans.ts re-exports from here), the in-app subscription page, the server gates
 * (server/middleware/featureGate.ts), GET /api/billing/plans and the Stripe price-id map.
 *
 * Owner decisions (2026-11-18, prices revised 2026-11-28 and again for A1):
 *   - NO free plan: three self-serve plans (Starter, Professional, Enterprise), unlimited users on
 *     every plan; Practice and Managed are assisted sales (no checkout; Practice is a quote with no
 *     figure, Managed shows a "from" monthly price);
 *   - Starter, Professional and Enterprise are billed monthly or yearly, each with its own
 *     explicit price (yearly is not a formula); no quarterly. Prices are AED excluding VAT;
 *   - one package for companies that keep their existing accounting software, "E-invoicing"
 *     (EINVOICE_PLAN_ID): annual only, e-invoicing and the parties and documents it needs, none of
 *     the accounting modules. It is marketed as unlimited e-invoices; the server holds a hidden
 *     internal safeguard that is deliberately NOT part of this module;
 *   - e-invoicing is also part of Starter, Professional, Enterprise, Practice and Managed;
 *   - a 14-day free trial of the top plan, no card (shared/trial.ts); then choose a plan;
 *   - plan limits are enforced: a module the plan does not include is read-only (its data stays
 *     readable, nothing is deleted); after the trial without an active paid plan the workspace is locked.
 *
 * The stored `subscriptions.plan_id` for a company without a paid plan is the legacy value
 * "free" (NO_PLAN_ID): it means "trial, then no plan", never a Free plan with its own limits.
 */
import { TRIAL_DAYS, trialEndDate } from "./trial";
import { getPriceBook } from "./plan-prices";

export const PAID_PLAN_IDS = ["starter", "professional", "enterprise"] as const;
export type PaidPlanId = (typeof PAID_PLAN_IDS)[number];

/** Practice: assisted sale, quote on request, assigned by an NR admin only (no checkout). */
export const PRACTICE_PLAN_ID = "practice";
/** Managed: the software plus NR's finance team; assisted sale, "from" price, no checkout. */
export const MANAGED_PLAN_ID = "managed";
/** The E-invoicing package: annual only, no accounting modules. */
export const EINVOICE_PLAN_ID = "einvoice";

/** Accounting tiers, lowest to highest: the order feature minimums are measured in. */
export const TIER_PLAN_IDS = [
  "starter",
  "professional",
  "enterprise",
  PRACTICE_PLAN_ID,
  MANAGED_PLAN_ID,
] as const;
export type TierPlanId = (typeof TIER_PLAN_IDS)[number];

/** Every package a company can be stored on (the accounting tiers plus E-invoicing). */
export const PLAN_IDS = [...TIER_PLAN_IDS, EINVOICE_PLAN_ID] as const;
export type PlanId = (typeof PLAN_IDS)[number];

/** Packages that can be bought online (Stripe): the three plans and the E-invoicing package. */
export const CHECKOUT_PLAN_IDS = [...PAID_PLAN_IDS, EINVOICE_PLAN_ID] as const;
export type CheckoutPlanId = (typeof CHECKOUT_PLAN_IDS)[number];

/** Stored plan id of a company without a paid plan (trial, then no plan). */
export const NO_PLAN_ID = "free";
/** The trial runs on the top plan. */
export const TOP_PLAN_ID: PaidPlanId = "enterprise";

export type BillingCycle = "monthly" | "yearly";
export const BILLING_CYCLES: readonly BillingCycle[] = ["monthly", "yearly"];
export const PLAN_CURRENCY = "AED";

/**
 * Feature flags. `bookkeeping` is the core (sales, purchases, banking, ledger, VAT, inventory)
 * that every accounting plan includes; it is what a company with no plan after its trial loses
 * (writes only), and what the E-invoicing package does not have. `einvoicing` is preparing,
 * submitting and receiving e-invoices; `einvoiceCore` is the customers, suppliers, items and
 * sales documents an e-invoice needs. Both are in every plan and in the E-invoicing package.
 * The rest are the modules plans differ on, plus the all-plan modules older route-level gates
 * still name.
 */
export const PLAN_FEATURES = [
  "bookkeeping",
  "einvoicing",
  "einvoiceCore",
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
export const FEATURE_MIN_PLAN: Record<PlanFeature, PaidPlanId> = {
  bookkeeping: "starter",
  einvoicing: "starter",
  einvoiceCore: "starter",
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
  /**
   * AI credits a company may use per month. 0 = AI refused (never unlimited); UNLIMITED (-1) is
   * not used for AI on any plan (T-719).
   */
  aiCreditsPerMonth: number;
  /**
   * Monthly AI provider cost cap in USD for the company (T-719). Internal: never shown to
   * customers (publicPlanCatalog strips it). The meter applies it after an ai_usage_limits row and
   * before the AI_MONTHLY_COST_CAP_USD env. 0 on plans with no AI credits (those are refused
   * before any cost is read); never UNLIMITED.
   */
  aiCostCapUsdPerMonth: number;
  maxStorageMb: number;
}

export const UNLIMITED = -1;

/**
 * AI allowance per plan (owner decision, T-719): credits per month and the matching monthly cost
 * cap in USD. The trial gets 100 credits and the Starter cost cap (no card is taken).
 */
export const AI_ALLOWANCE = {
  starter: { credits: 50, costCapUsd: 2 },
  professional: { credits: 300, costCapUsd: 6 },
  enterprise: { credits: 500, costCapUsd: 10 },
  /** Managed and Practice. */
  managed: { credits: 1500, costCapUsd: 30 },
  trial: { credits: 100, costCapUsd: 2 },
} as const;

export interface PlanDefinition {
  id: PaidPlanId;
  /** Price per month in AED when billed monthly (excluding VAT). */
  readonly monthlyPrice: number;
  featured?: boolean;
  /** "trial" opens a workspace (/register); "contact" writes to us. */
  cta: "trial" | "contact";
  limits: PlanLimits;
}

/**
 * PRICES are not in this file. Owner decision (A1, reverses STEP3): platform admins set plan
 * prices in the admin Pricing panel (`plan_prices` table, append-only, audited). The server reads
 * them through server/services/billing/plan-prices.ts; the browser reads them from
 * GET /api/billing/plans. This module only reads the live price book (shared/plan-prices.ts);
 * the defaults for an empty table are in shared/plan-price-defaults.ts (server and tests only).
 * Prices are AED EXCLUDING VAT. Yearly is stored explicitly, never derived from the monthly price.
 * There is no Free plan (owner decision).
 */
export const PLAN_MONTHLY_PRICES: Readonly<Record<PaidPlanId, number>> = {
  get starter() {
    return getPriceBook().starter.monthly;
  },
  get professional() {
    return getPriceBook().professional.monthly;
  },
  get enterprise() {
    return getPriceBook().enterprise.monthly;
  },
};
export const PLAN_YEARLY_PRICES: Readonly<Record<PaidPlanId, number>> = {
  get starter() {
    return getPriceBook().starter.yearly;
  },
  get professional() {
    return getPriceBook().professional.yearly;
  },
  get enterprise() {
    return getPriceBook().enterprise.yearly;
  },
};

export const PLAN_DEFINITIONS: readonly PlanDefinition[] = [
  {
    id: "starter",
    get monthlyPrice() {
      return PLAN_MONTHLY_PRICES.starter;
    },
    cta: "trial",
    limits: {
      maxUsers: UNLIMITED,
      maxCompanies: 1,
      maxInvoicesPerMonth: 200,
      maxReceiptsPerMonth: 200,
      aiCreditsPerMonth: AI_ALLOWANCE.starter.credits,
      aiCostCapUsdPerMonth: AI_ALLOWANCE.starter.costCapUsd,
      maxStorageMb: 5120,
    },
  },
  {
    id: "professional",
    get monthlyPrice() {
      return PLAN_MONTHLY_PRICES.professional;
    },
    featured: true,
    cta: "trial",
    limits: {
      maxUsers: UNLIMITED,
      maxCompanies: 3,
      maxInvoicesPerMonth: UNLIMITED,
      maxReceiptsPerMonth: UNLIMITED,
      aiCreditsPerMonth: AI_ALLOWANCE.professional.credits,
      aiCostCapUsdPerMonth: AI_ALLOWANCE.professional.costCapUsd,
      maxStorageMb: 25600,
    },
  },
  {
    id: "enterprise",
    get monthlyPrice() {
      return PLAN_MONTHLY_PRICES.enterprise;
    },
    cta: "contact",
    limits: {
      maxUsers: UNLIMITED,
      maxCompanies: UNLIMITED,
      maxInvoicesPerMonth: UNLIMITED,
      maxReceiptsPerMonth: UNLIMITED,
      aiCreditsPerMonth: AI_ALLOWANCE.enterprise.credits,
      aiCostCapUsdPerMonth: AI_ALLOWANCE.enterprise.costCapUsd,
      maxStorageMb: UNLIMITED,
    },
  },
];

/** Practice: the Enterprise feature set and limits; the commercial terms are a quote. */
export const PRACTICE_LIMITS: PlanLimits = {
  maxUsers: UNLIMITED,
  maxCompanies: UNLIMITED,
  maxInvoicesPerMonth: UNLIMITED,
  maxReceiptsPerMonth: UNLIMITED,
  aiCreditsPerMonth: AI_ALLOWANCE.managed.credits,
  aiCostCapUsdPerMonth: AI_ALLOWANCE.managed.costCapUsd,
  maxStorageMb: UNLIMITED,
};

// ── The E-invoicing package ──────────────────────────────────────────────────────────────────

/** Managed: AED per month, excluding VAT, "from" (the final price is quoted per company). */
export function managedFromMonthlyPrice(): number {
  return getPriceBook().managedFromMonthly;
}

/** E-invoicing: AED per company per year, excluding VAT. Annual only: there is no monthly price. */
export function einvoiceYearlyPrice(): number {
  return getPriceBook().einvoiceYearly;
}
/**
 * Limits of the package. The document allowance is the real limit; the rest are cost caps: one
 * company, no AI credits and no receipts (it has no bookkeeping), and storage for the archived
 * XML and PDFs only. The owner may revise the storage figure here.
 */
export const EINVOICE_LIMITS: PlanLimits = {
  maxUsers: UNLIMITED,
  maxCompanies: 1,
  maxInvoicesPerMonth: UNLIMITED,
  maxReceiptsPerMonth: 0,
  aiCreditsPerMonth: 0,
  aiCostCapUsdPerMonth: 0,
  maxStorageMb: 2048,
};
/** Features of the package: e-invoicing and the parties and documents it strictly needs. */
export const EINVOICE_PACKAGE_FEATURES: readonly PlanFeature[] = [
  "einvoicing",
  "einvoiceCore",
  // Foreign-currency e-invoices are in scope (owner decision).
  "multiCurrency",
];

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
  aiCreditsPerMonth: AI_ALLOWANCE.trial.credits,
  aiCostCapUsdPerMonth: AI_ALLOWANCE.trial.costCapUsd,
  maxStorageMb: 1024,
};

/** After the trial without a plan: nothing new is created; existing data stays readable. */
export const NO_PLAN_LIMITS: PlanLimits = {
  maxUsers: UNLIMITED,
  maxCompanies: 0,
  maxInvoicesPerMonth: 0,
  maxReceiptsPerMonth: 0,
  aiCreditsPerMonth: 0,
  aiCostCapUsdPerMonth: 0,
  maxStorageMb: 0,
};

const ORDER: readonly string[] = TIER_PLAN_IDS;

export function isPaidPlanId(id: unknown): id is PaidPlanId {
  return typeof id === "string" && (PAID_PLAN_IDS as readonly string[]).includes(id);
}

export function planDefinition(id: PaidPlanId): PlanDefinition {
  return PLAN_DEFINITIONS.find((p) => p.id === id)!;
}

export function isPlanId(id: unknown): id is PlanId {
  return typeof id === "string" && (PLAN_IDS as readonly string[]).includes(id);
}

export function isCheckoutPlanId(id: unknown): id is CheckoutPlanId {
  return typeof id === "string" && (CHECKOUT_PLAN_IDS as readonly string[]).includes(id);
}

/** Rank on the accounting tiers (Practice sits above Enterprise); -1 for the E-invoicing package. */
export function planRank(id: PlanId): number {
  return ORDER.indexOf(id);
}

export function planIncludes(id: PlanId, feature: PlanFeature): boolean {
  if (id === EINVOICE_PLAN_ID) return EINVOICE_PACKAGE_FEATURES.includes(feature);
  return planRank(id) >= planRank(FEATURE_MIN_PLAN[feature]);
}

/** Limits of any package (Practice follows Enterprise; E-invoicing has its own caps). */
export function packageLimits(id: PlanId): PlanLimits {
  if (id === EINVOICE_PLAN_ID) return { ...EINVOICE_LIMITS };
  if (id === PRACTICE_PLAN_ID || id === MANAGED_PLAN_ID) return { ...PRACTICE_LIMITS };
  return { ...planDefinition(id).limits };
}

export function planFeatures(id: PlanId): Record<PlanFeature, boolean> {
  return Object.fromEntries(PLAN_FEATURES.map((f) => [f, planIncludes(id, f)])) as Record<
    PlanFeature,
    boolean
  >;
}

const NO_FEATURES = Object.fromEntries(PLAN_FEATURES.map((f) => [f, false])) as Record<
  PlanFeature,
  boolean
>;

/** Price per billing period in AED: the month's price, or the year's explicit price. */
export function planPrice(id: PaidPlanId, cycle: BillingCycle): number {
  return cycle === "yearly" ? PLAN_YEARLY_PRICES[id] : PLAN_MONTHLY_PRICES[id];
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
export function maxYearlySavingPercent(): number {
  return Math.max(...PAID_PLAN_IDS.map(yearlySavingPercent));
}

// ── Entitlement: what a company may do right now ─────────────────────────────────────────────

/**
 * trial   — no paid plan, inside the trial: the top plan's features (TRIAL_LIMITS caps).
 * active  — on a paid plan, Practice or the E-invoicing package: its features and limits.
 * expired — no paid plan, trial over: workspace locked (no features, NO_PLAN_LIMITS).
 */
export type PlanState = "trial" | "active" | "expired";

export interface Entitlement {
  state: PlanState;
  /** The plan whose features apply (the top plan during the trial); null when expired. */
  planId: PlanId | null;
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

/**
 * Pure entitlement rule (the server gates and the subscription API both call it). Only the stored
 * plan id and subscription status can raise an entitlement: never a URL, a query parameter, a
 * chosen-plan record or a request body.
 */
export function resolveEntitlement(input: EntitlementInput, now: Date = new Date()): Entitlement {
  const status = (input.status ?? "active").toLowerCase();
  if (isPlanId(input.planId) && ENTITLED_STATUSES.has(status)) {
    return {
      state: "active",
      planId: input.planId,
      features: planFeatures(input.planId),
      limits: packageLimits(input.planId),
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
    state: "expired",
    planId: null,
    features: { ...NO_FEATURES },
    limits: { ...NO_PLAN_LIMITS },
    trialEndsAt: end ? end.toISOString() : null,
  };
}

/** Lowest plan that unlocks `feature` (the upgrade hint). */
export function requiredPlanFor(feature: PlanFeature): PaidPlanId {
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
 * Public JSON for GET /api/billing/plans (the pricing page renders the same values). Starter,
 * Professional and Enterprise have a monthly and a yearly price; Practice has `pricing: null` and
 * `quote: true` (assisted sale, no published price); E-invoicing is yearly only (`monthly: null`,
 * `cycles: ["yearly"]`); it is marketed as unlimited e-invoices and carries no figure for a
 * document cap (an internal safeguard lives in the server, never here). Managed is a contact-us
 * card with a "from" monthly price. `checkout` says whether it can be bought online.
 * Prices are AED excluding VAT.
 */
/** Limits for public JSON: the AI cost cap is an internal figure and is never published. */
export type PublicPlanLimits = Omit<PlanLimits, "aiCostCapUsdPerMonth">;
export function publicLimits(l: PlanLimits): PublicPlanLimits {
  const { aiCostCapUsdPerMonth: _internal, ...rest } = l;
  return rest;
}

export function publicPlanCatalog() {
  return {
    currency: PLAN_CURRENCY,
    cycles: BILLING_CYCLES,
    vatIncluded: false,
    trial: { days: TRIAL_DAYS, planId: TOP_PLAN_ID, cardRequired: false },
    plans: [
      ...PLAN_DEFINITIONS.map((p) => ({
        id: p.id as PlanId,
        featured: !!p.featured,
        quote: false,
        checkout: true,
        cycles: BILLING_CYCLES,
        pricing: {
          monthly: planPrice(p.id, "monthly") as number | null,
          yearly: planPrice(p.id, "yearly") as number | null,
          currency: PLAN_CURRENCY,
        } as { monthly: number | null; yearly: number | null; currency: string } | null,
        priceFrom: false,
        features: planFeatures(p.id),
        limits: publicLimits(p.limits),
      })),
      {
        id: PRACTICE_PLAN_ID as PlanId,
        featured: false,
        quote: true,
        checkout: false,
        cycles: [] as readonly BillingCycle[],
        pricing: null,
        priceFrom: false,
        features: planFeatures(PRACTICE_PLAN_ID),
        limits: publicLimits(PRACTICE_LIMITS),
      },
      {
        // Managed: software plus NR's finance team. A contact-us card with a "from" price.
        id: MANAGED_PLAN_ID as PlanId,
        featured: false,
        quote: true,
        checkout: false,
        cycles: [] as readonly BillingCycle[],
        pricing: {
          monthly: managedFromMonthlyPrice() as number | null,
          yearly: null as number | null,
          currency: PLAN_CURRENCY,
        },
        priceFrom: true,
        features: planFeatures(MANAGED_PLAN_ID),
        limits: publicLimits(PRACTICE_LIMITS),
      },
      {
        id: EINVOICE_PLAN_ID as PlanId,
        featured: false,
        quote: false,
        checkout: true,
        cycles: ["yearly"] as readonly BillingCycle[],
        pricing: { monthly: null, yearly: einvoiceYearlyPrice(), currency: PLAN_CURRENCY },
        priceFrom: false,
        features: planFeatures(EINVOICE_PLAN_ID),
        limits: publicLimits(EINVOICE_LIMITS),
      },
    ],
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
