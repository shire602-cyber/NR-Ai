import { membershipInForceRaw } from "./firm/link-window";
import {
  BILLING_CYCLES,
  EINVOICE_LIMITS,
  EINVOICE_PLAN_ID,
  NO_PLAN_LIMITS,
  PLAN_DEFINITIONS,
  PRACTICE_LIMITS,
  isBillingCycle,
  isCheckoutPlanId,
  planRank,
  type BillingCycle,
  type PlanId,
  type PlanLimits as SharedPlanLimits,
} from "../../shared/plans";
import Stripe from "stripe";
import type { Company, Subscription } from "../../shared/schema";
import { storage } from "../storage";
import { createLogger } from "../config/logger";
import { getEnv } from "../config/env";
import { recordGrowthEventSafe } from "./growth/activation-ledger";
import { recordEntityLostSafe, recordPaymentRefundedSafe } from "./growth/payment-sources";
import { pq } from "./connectors/pq";
import { DomainError, errorMessage } from "../errors";
import { enqueueEmail } from "../outbox";
import {
  PLAN_PRICE_MAP,
  currentPrice,
  planForStripePrice,
  stripePriceIdFor,
} from "./billing/plan-prices";

const log = createLogger("stripe");

let stripe: Stripe | null = null;

export function getStripe(): Stripe | null {
  if (stripe) return stripe;
  const env = getEnv();
  const key = env.STRIPE_SECRET_KEY;
  if (!key) {
    log.warn("Stripe not configured — STRIPE_SECRET_KEY not set");
    return null;
  }
  // Pinned to the API version the webhook handlers were written against, which is
  // older than the SDK's LatestApiVersion literal.
  stripe = new Stripe(key, {
    apiVersion: "2024-12-18.acacia" as unknown as Stripe.LatestApiVersion,
  });
  return stripe;
}

export function isStripeConfigured(): boolean {
  return !!getStripe();
}

/** The cycles a package is sold in: the E-invoicing package is yearly only. */
export function checkoutCycles(planId: string): readonly BillingCycle[] {
  return planId === EINVOICE_PLAN_ID ? ["yearly"] : BILLING_CYCLES;
}

/**
 * Stripe price ids per package and cycle. The current ids come from the admin Pricing panel
 * (plan_prices, via server/services/billing/plan-prices.ts, which also keeps every historical id
 * for webhook mapping). PLAN_PRICE_MAP is only the environment default, STRIPE_PRICE_<PLAN>_<CYCLE>,
 * used while a plan and cycle has no plan_prices row.
 */
export { PLAN_PRICE_MAP };

/** Refuse checkout for a plan and cycle whose current price has no Stripe price id. */
async function requireStripePriceId(planId: string, billingCycle: BillingCycle): Promise<string> {
  const current = await currentPrice(planId, billingCycle);
  const priceId = current ? current.stripePriceId : await stripePriceIdFor(planId, billingCycle);
  if (!priceId || !isCheckoutPlanId(planId) || !checkoutCycles(planId).includes(billingCycle)) {
    throw new DomainError(
      "PLAN_PRICE_NO_STRIPE_ID",
      422,
      { planId, billingCycle },
      `No Stripe price is set for ${planId} (${billingCycle}); an administrator must add it in Admin > Pricing.`
    );
  }
  // A price an admin saved while Stripe was not configured is stored "not verified". It is checked
  // against Stripe now, at first checkout (amount, currency, interval, tax behavior); a mismatch
  // refuses the checkout (PLAN_PRICE_STRIPE_MISMATCH) until an administrator records a correct id.
  if (current && current.source === "database" && !current.stripeVerified && getStripe()) {
    const { verifyStripePrice } = await import("./billing/plan-price-admin");
    await verifyStripePrice(priceId, current.amountFils, billingCycle);
  }
  return priceId;
}

interface PlanLimits {
  maxUsers: number;
  maxInvoices: number;
  maxReceipts: number;
  aiCreditsRemaining: number;
  maxCompanies: number;
  maxStorageMb: number;
  aiCreditsPerMonth: number;
}

// Limits stored on the subscription row, from the one plan module (shared/plans.ts, WQ7). "free"
// is the stored id of a company without a paid plan (its trial, then read-only).
function storedLimits(l: SharedPlanLimits): PlanLimits {
  return {
    maxUsers: l.maxUsers,
    maxInvoices: l.maxInvoicesPerMonth,
    maxReceipts: l.maxReceiptsPerMonth,
    aiCreditsRemaining: l.aiCreditsPerMonth,
    maxCompanies: l.maxCompanies,
    maxStorageMb: l.maxStorageMb,
    aiCreditsPerMonth: l.aiCreditsPerMonth,
  };
}

const PLAN_LIMITS: Record<string, PlanLimits> = {
  free: storedLimits(NO_PLAN_LIMITS),
  practice: storedLimits(PRACTICE_LIMITS),
  managed: storedLimits(PRACTICE_LIMITS),
  [EINVOICE_PLAN_ID]: storedLimits(EINVOICE_LIMITS),
  ...Object.fromEntries(PLAN_DEFINITIONS.map((p) => [p.id, storedLimits(p.limits)])),
};

function subscriptionPlanChangeFields(planId: string, billingCycle: BillingCycle) {
  const limits = PLAN_LIMITS[planId] || PLAN_LIMITS.free;
  return {
    planId,
    planName: planId.charAt(0).toUpperCase() + planId.slice(1),
    billingCycle,
    maxUsers: limits.maxUsers,
    maxInvoices: limits.maxInvoices,
    maxReceipts: limits.maxReceipts,
    maxCompanies: limits.maxCompanies,
    maxStorageMb: limits.maxStorageMb,
    aiCreditsPerMonth: limits.aiCreditsPerMonth,
  };
}

/** Seats billed: company members (min 1). Plans priced per seat set STRIPE_PER_SEAT=true. */
export async function billableSeats(companyId: string): Promise<number> {
  const { rows } = await pq<{ n: string }>(
    `SELECT count(*) AS n FROM company_users cu WHERE company_id = $1 AND ${membershipInForceRaw("cu")}`,
    [companyId]
  );
  return Math.max(1, Number(rows[0]?.n ?? 1));
}

const perSeat = () => process.env.STRIPE_PER_SEAT === "true";

const CHECKOUT_MIN_TRIAL_SECONDS = 48 * 60 * 60;
const CHECKOUT_SESSION_LOOKBACK_SECONDS = 24 * 60 * 60;
// Stripe requires at least 30 minutes. Include time for the coupon and session API calls.
const CHECKOUT_RESERVATION_SECONDS = 35 * 60;

function checkoutInProgress() {
  return new DomainError(
    "STRIPE_CHECKOUT_IN_PROGRESS",
    409,
    undefined,
    "A checkout is already in progress. Complete it in its original tab or try again after it expires."
  );
}

type ExpectedCheckout = {
  planId: string;
  billingCycle: string;
  priceId: string;
  quantity: number;
};

/** True when an open session is for exactly what is being asked for now (plan, cycle, price, seats). */
function isSameCheckout(session: Stripe.Checkout.Session, expected: ExpectedCheckout): boolean {
  if (!session.url) return false;
  if (session.metadata?.planId !== expected.planId) return false;
  if (session.metadata?.billingCycle !== expected.billingCycle) return false;
  const items = session.line_items?.data ?? [];
  return (
    items.length === 1 &&
    items[0].price?.id === expected.priceId &&
    (items[0].quantity ?? 1) === expected.quantity
  );
}

/**
 * Returns null when a previous checkout has already activated the subscription, `{ reuseUrl }` when
 * an identical checkout is still open (the customer backed out of it), or the new reservation. A
 * still-open checkout for a different plan is expired first, so two payable sessions never coexist.
 */
async function reserveCheckout(
  stripeClient: Stripe,
  company: Company,
  subscription: Subscription,
  customerId: string,
  legacySessionCutoff: number,
  expected: ExpectedCheckout
): Promise<{ expiresAt: number; previous: Date | null } | { reuseUrl: string } | null> {
  const previous = company.stripeFirstCheckoutExpiresAt ?? null;

  // Check Stripe even if creation lost its response or the completion webhook is delayed.
  // With no reservation, also check for sessions created before this guard was deployed.
  const previousExpiry = previous ? Math.floor(previous.getTime() / 1000) : null;
  const createdAfter =
    previousExpiry === null
      ? legacySessionCutoff
      : previousExpiry - CHECKOUT_SESSION_LOOKBACK_SECONDS;
  let stripeExpired = false;
  for await (const session of stripeClient.checkout.sessions.list({
    customer: customerId,
    created: { gte: createdAfter },
    expand: ["data.line_items"],
  })) {
    if (session.mode !== "subscription" || session.metadata?.companyId !== company.id) continue;
    // Open sessions also include checkouts created before returning customers were reserved.
    if (session.status === "open") {
      if (isSameCheckout(session, expected)) return { reuseUrl: session.url as string };
      // Expire before anything new is created. If the expire fails (for example the customer just
      // paid it), refuse with "checkout in progress": nothing new is created, and the completion
      // webhook or the next attempt settles it.
      try {
        await stripeClient.checkout.sessions.expire(session.id);
      } catch {
        throw checkoutInProgress();
      }
      session.status = "expired";
    }
    // A legacy session can complete after the subscription list was read.
    if (session.status === "complete") {
      const result = await reconcileCheckout(stripeClient, session, subscription);
      if (result === "applied") return null;
      if (result !== "closed") throw checkoutInProgress();
    }
    const matchesReservation =
      previousExpiry !== null && session.metadata.firstCheckoutExpiry === String(previousExpiry);
    if (previousExpiry !== null && !matchesReservation) continue;
    if (session.status !== "complete" && session.status !== "expired") {
      throw checkoutInProgress();
    }
    if (matchesReservation) stripeExpired = true;
  }
  if (previous && previous.getTime() > Date.now() && !stripeExpired) throw checkoutInProgress();
  const expiresAt = Math.max(
    Math.floor(Date.now() / 1000) + CHECKOUT_RESERVATION_SECONDS,
    (previousExpiry ?? 0) + 1
  );
  const result = await pq(
    `UPDATE companies
        SET stripe_first_checkout_expires_at = $2
      WHERE id = $1 AND stripe_first_checkout_expires_at IS NOT DISTINCT FROM $3
        AND EXISTS (
          SELECT 1 FROM subscriptions WHERE company_id = $1
            AND stripe_subscription_id IS NULL AND stripe_checkout_completed = $4
        )`,
    [company.id, new Date(expiresAt * 1000), previous, subscription.stripeCheckoutCompleted]
  );
  if (!result.rowCount) throw checkoutInProgress();
  return { expiresAt, previous };
}

const DEFINITE_STRIPE_REJECTIONS = new Set([
  "StripeInvalidRequestError",
  "StripeAuthenticationError",
  "StripePermissionError",
  "StripeRateLimitError",
  "StripeIdempotencyError",
]);

/** True only for Stripe 4xx rejections, where no checkout session was created. */
function isDefiniteStripeRejection(err: unknown): boolean {
  const type = (err as { type?: unknown } | null)?.type;
  return typeof type === "string" && DEFINITE_STRIPE_REJECTIONS.has(type);
}

/**
 * Puts the reservation back to its previous value, only if it is still the one this call set (a
 * newer reservation is never cleared). Best effort: the original error is what the caller sees.
 */
async function releaseCheckoutReservation(
  companyId: string,
  reservedExpiry: number,
  previous: Date | null
): Promise<void> {
  try {
    await pq(
      `UPDATE companies SET stripe_first_checkout_expires_at = $3
        WHERE id = $1 AND stripe_first_checkout_expires_at = $2`,
      [companyId, new Date(reservedExpiry * 1000), previous]
    );
  } catch (releaseErr) {
    log.warn(
      { companyId, err: errorMessage(releaseErr) },
      "Could not release checkout reservation after a failed session create"
    );
  }
}

function stripeTaxMissing(): boolean {
  return (
    process.env.NODE_ENV === "production" &&
    !process.env.STRIPE_TAX_RATE_VAT &&
    process.env.STRIPE_AUTOMATIC_TAX !== "true"
  );
}

const MISSING_TAX_MESSAGE =
  "No Stripe tax is configured: subscription checkouts will charge no VAT. Set STRIPE_TAX_RATE_VAT or STRIPE_AUTOMATIC_TAX=true.";

/** Log line at each checkout start (names only, never values). Never blocks checkout. */
export function logMissingStripeTaxConfig(): void {
  if (stripeTaxMissing()) {
    log.error({ missing: ["STRIPE_TAX_RATE_VAT", "STRIPE_AUTOMATIC_TAX"] }, MISSING_TAX_MESSAGE);
  }
}

let missingTaxAlerted = false;

/**
 * At startup: the same log line plus one ops alert per process start. Never throws and never
 * waits on the alert, so a failing alert or missing email setup cannot delay or stop startup.
 */
export function checkStripeTaxConfigAtStartup(): void {
  try {
    if (!stripeTaxMissing()) return;
    logMissingStripeTaxConfig();
    if (missingTaxAlerted) return;
    missingTaxAlerted = true;
    void import("./monitoring")
      .then(({ captureException }) =>
        captureException(new Error(MISSING_TAX_MESSAGE), {
          code: "STRIPE_TAX_NOT_CONFIGURED",
          jobName: "stripe-tax-config",
        })
      )
      .catch(() => undefined);
  } catch {
    // Startup must never fail because of this check.
  }
}

export async function createCheckoutSession(
  companyId: string,
  planId: string,
  billingCycle: "monthly" | "yearly",
  successUrl: string,
  cancelUrl: string
): Promise<string | null> {
  const stripeClient = getStripe();
  if (!stripeClient) throw new Error("Stripe not configured");

  const priceId = await requireStripePriceId(planId, billingCycle);
  logMissingStripeTaxConfig();

  // Get or create Stripe customer
  let subscription = await storage.getSubscription(companyId);
  if (!subscription) throw new DomainError("SUBSCRIPTION_NOT_FOUND", 404);
  if (subscription.stripeSubscriptionId) return successUrl;
  const company = await storage.getCompany(companyId);
  if (!company) throw new DomainError("COMPANY_NOT_FOUND", 404);
  let customerId = subscription.stripeCustomerId;
  const legacySessionCutoff = Math.floor(Date.now() / 1000) - CHECKOUT_SESSION_LOOKBACK_SECONDS;

  if (!customerId) {
    const customer = await stripeClient.customers.create(
      {
        metadata: { companyId },
        name: company.name || undefined,
        email: company.contactEmail || undefined,
      },
      { idempotencyKey: "checkout-customer:" + companyId }
    );
    customerId = customer.id;
    subscription = await storage.updateSubscription(subscription.id, {
      stripeCustomerId: customerId,
    });
    if (subscription.stripeSubscriptionId) return successUrl;
  } else if (await recoverStripeSubscription(stripeClient, subscription, customerId)) {
    return successUrl;
  }

  // A first paid invoice can earn a referral discount even after the product trial ends.
  const firstSubscription = !subscription.stripeCheckoutCompleted && subscription.planId === "free";
  const expectedQuantity = perSeat() ? await billableSeats(companyId) : 1;
  const reserved = await reserveCheckout(
    stripeClient,
    company,
    subscription,
    customerId,
    legacySessionCutoff,
    { planId, billingCycle, priceId, quantity: expectedQuantity }
  );
  if (reserved === null) return successUrl;
  if ("reuseUrl" in reserved) return reserved.reuseUrl;
  const { expiresAt: checkoutExpiry, previous: previousReservation } = reserved;
  let createAttempted = false;
  try {
    const quantity = expectedQuantity;
    // Referee reward: a percent-off coupon applied to the first paid invoice.
    const coupon = firstSubscription ? await refereeCouponFor(companyId) : null;
    const vatTaxRate = process.env.STRIPE_TAX_RATE_VAT;

    const trialEnd =
      firstSubscription && subscription.trialEndsAt
        ? Math.floor(subscription.trialEndsAt.getTime() / 1000)
        : 0;
    const hasRemainingTrial = trialEnd >= Math.ceil(Date.now() / 1000) + CHECKOUT_MIN_TRIAL_SECONDS;

    createAttempted = true;
    const session = await stripeClient.checkout.sessions.create(
      {
        customer: customerId,
        mode: "subscription",
        line_items: [
          { price: priceId, quantity, ...(vatTaxRate ? { tax_rates: [vatTaxRate] } : {}) },
        ],
        success_url: successUrl,
        cancel_url: cancelUrl,
        metadata: {
          companyId,
          planId,
          billingCycle,
          firstCheckoutExpiry: String(checkoutExpiry),
        },
        expires_at: checkoutExpiry,
        ...(coupon ? { discounts: [{ coupon }] } : {}),
        ...(process.env.STRIPE_AUTOMATIC_TAX === "true"
          ? { automatic_tax: { enabled: true } }
          : {}),
        subscription_data: {
          metadata: { companyId, planId, billingCycle },
          ...(hasRemainingTrial ? { trial_end: trialEnd } : {}),
        },
      },
      { idempotencyKey: `checkout-session:${companyId}:${checkoutExpiry}` }
    );

    return session.url;
  } catch (err) {
    // The reservation was committed before Stripe was called. Give it back only when no session
    // can exist: the create call was never made, or Stripe definitively rejected it. After an
    // ambiguous failure (connection error, timeout, 5xx) the session may exist or still be
    // created, and the reservation is the only guard against a second checkout.
    if (!createAttempted || isDefiniteStripeRejection(err)) {
      await releaseCheckoutReservation(companyId, checkoutExpiry, previousReservation);
    }
    throw err;
  }
}

const OVERDUE_STATUSES = new Set(["past_due", "unpaid"]);

/** True when the change raises the plan, the seats or moves monthly to yearly (a downgrade never does). */
function isUpgradeChange(
  current: { planId: string; billingCycle: string; seats: number },
  next: { planId: string; billingCycle: string; seats: number }
): boolean {
  if (next.planId !== current.planId) {
    const from = planRank(current.planId as PlanId);
    const to = planRank(next.planId as PlanId);
    // A plan outside the tier ladder (the E-invoicing package) cannot be ranked: treat as a raise.
    if (from < 0 || to < 0 || to > from) return true;
  }
  if (next.seats > current.seats) return true;
  return current.billingCycle === "monthly" && next.billingCycle === "yearly";
}

function paymentOverdue() {
  return new DomainError(
    "PAYMENT_OVERDUE",
    402,
    { action: "pay_invoice", portal: "/api/companies/:companyId/billing/portal" },
    "Your last payment is overdue. Pay the open invoice or update your card in Billing before upgrading, adding seats or switching to yearly billing."
  );
}

/**
 * Plan / cycle / seat change on a live subscription with proration (Stripe
 * creates the prorated invoice items on the next invoice).
 */
export async function changeSubscriptionPlan(
  companyId: string,
  change: { planId?: string; billingCycle?: "monthly" | "yearly"; seats?: number }
): Promise<{ planId: string; billingCycle: string; seats: number }> {
  const stripeClient = getStripe();
  if (!stripeClient) throw new DomainError("STRIPE_NOT_CONFIGURED", 503);
  const subscription = await storage.getSubscription(companyId);
  if (!subscription?.stripeSubscriptionId) {
    throw new DomainError(
      "NO_PAID_SUBSCRIPTION",
      409,
      undefined,
      "Start a paid subscription through checkout first"
    );
  }
  const planId = change.planId ?? subscription.planId;
  const billingCycle = (change.billingCycle ?? subscription.billingCycle ?? "monthly") as
    | "monthly"
    | "yearly";
  const seats = change.seats ?? (perSeat() ? await billableSeats(companyId) : 1);
  const stripeSubscriptionId = subscription.stripeSubscriptionId;
  const sub = await stripeClient.subscriptions.retrieve(stripeSubscriptionId);
  const item = sub.items.data[0];
  const itemId = item?.id;
  // Overdue accounts may pay, change the card, downgrade or cancel, but not buy more.
  const overdue =
    OVERDUE_STATUSES.has(subscription.status ?? "") || OVERDUE_STATUSES.has(sub.status);
  if (overdue) {
    // Compare only what the request names, against what Stripe bills now (local row as fallback).
    const billed = await planForStripePrice(item?.price?.id);
    const currentSeats = item?.quantity ?? subscription.seatCount ?? 1;
    const current = {
      planId: billed?.planId ?? subscription.planId,
      billingCycle: billed?.billingCycle ?? subscription.billingCycle ?? "monthly",
      seats: currentSeats,
    };
    if (
      isUpgradeChange(current, {
        planId: change.planId ?? current.planId,
        billingCycle: change.billingCycle ?? current.billingCycle,
        seats: change.seats ?? currentSeats,
      })
    ) {
      throw paymentOverdue();
    }
  }
  // Existing subscribers keep their Stripe price (owner rule): a seats-only change, or one that
  // names the plan and cycle they are already on, reuses the price on their subscription item,
  // never today's price from the admin panel (which would move them with proration).
  const samePlanAndCycle =
    planId === subscription.planId && billingCycle === (subscription.billingCycle ?? "monthly");
  const priceId =
    samePlanAndCycle && item?.price?.id
      ? item.price.id
      : await requireStripePriceId(planId, billingCycle);
  await stripeClient.subscriptions.update(stripeSubscriptionId, {
    items: [{ id: itemId, price: priceId, quantity: seats }],
    proration_behavior: "create_prorations",
    metadata: { companyId, planId, billingCycle },
  });
  const reconciled = await reconcileLinkedStripeSubscription(
    stripeClient,
    subscription,
    stripeSubscriptionId
  );
  if (!reconciled) throw new DomainError("NO_PAID_SUBSCRIPTION", 409);
  return reconciled;
}

export async function createPortalSession(
  stripeCustomerId: string,
  returnUrl: string
): Promise<string> {
  const stripeClient = getStripe();
  if (!stripeClient) throw new Error("Stripe not configured");

  const session = await stripeClient.billingPortal.sessions.create({
    customer: stripeCustomerId,
    return_url: returnUrl,
  });

  return session.url;
}

/** A 'processing' claim older than this is taken over by the next redelivery (T-653). */
export const STRIPE_EVENT_LEASE_MS = 5 * 60 * 1000;

/**
 * Idempotency with a lease (T-653). The event is claimed as 'processing' with a lease timestamp and
 * marked 'processed' only after dispatch succeeds, so a process killed mid-dispatch no longer turns
 * Stripe's redelivery into a skipped duplicate:
 *  - processed: skipped with a 2xx (the work is done).
 *  - fresh 'processing' claim: 409 EVENT_IN_PROGRESS. A 2xx would make Stripe stop retrying, and if
 *    the holder then died the event would be lost; a 409 makes Stripe retry after the lease expires.
 *  - stale 'processing' claim: taken over with a compare-and-set on the exact old lease token.
 *  - dispatch error: the claim is released (lease holder only) and the error rethrown (5xx), so
 *    Stripe's retry is processed.
 * A time lease alone is not exactly-once, so a takeover can dispatch a handler twice. Audit:
 * invoice.paid (billing documents ON CONFLICT, referral credits claimed by unique key, growth
 * event keyed on the invoice), charge.refunded (growth event keyed on the payment), and the
 * checkout/subscription handlers (state set from Stripe objects, entity-lost keyed on the
 * subscription) are idempotent. invoice.payment_failed is idempotent per Stripe invoice attempt too
 * (T-737: dunning_stage = LEAST(GREATEST(dunning_stage, attempt_count), 3); the email is deduped).
 */
export async function handleWebhookEvent(event: Stripe.Event): Promise<void> {
  const claim = await storage.claimStripeEvent(event.id, event.type, STRIPE_EVENT_LEASE_MS);
  if (claim.outcome === "processed") {
    log.info({ eventId: event.id }, "Duplicate Stripe event, skipping");
    return;
  }
  if (claim.outcome === "busy") {
    log.info({ eventId: event.id }, "Stripe event is being processed, asking Stripe to retry");
    throw new DomainError("STRIPE_EVENT_IN_PROGRESS", 409);
  }
  const lease = claim.lease;

  try {
    await dispatchWebhookEvent(event);
  } catch (err) {
    await storage
      .releaseStripeEvent(event.id, lease)
      .catch((releaseErr: unknown) =>
        log.error(
          { eventId: event.id, err: errorMessage(releaseErr) },
          "Could not release a failed Stripe event"
        )
      );
    throw err;
  }
  const completed = await storage.completeStripeEvent(event.id, lease);
  if (!completed) {
    log.warn({ eventId: event.id }, "Stripe event lease was taken over before completion");
  }
}

async function dispatchWebhookEvent(event: Stripe.Event): Promise<void> {
  switch (event.type) {
    case "checkout.session.completed": {
      const session = event.data.object as Stripe.Checkout.Session;
      await handleCheckoutCompleted(session);
      break;
    }
    case "checkout.session.async_payment_succeeded": {
      // Delayed payment methods: access starts here, once Stripe reports the payment as paid.
      await handleCheckoutCompleted(event.data.object as Stripe.Checkout.Session);
      break;
    }
    case "checkout.session.async_payment_failed": {
      // Nothing was granted while the payment was pending, so there is nothing to take back.
      // Never touch a subscription that is already linked: a late failure must not downgrade it.
      const session = event.data.object as Stripe.Checkout.Session;
      log.warn(
        { sessionId: session.id, companyId: session.metadata?.companyId },
        "Delayed checkout payment failed; no access granted"
      );
      break;
    }
    case "customer.subscription.updated": {
      const sub = event.data.object as Stripe.Subscription;
      await handleSubscriptionUpdated(sub);
      break;
    }
    case "customer.subscription.deleted": {
      const sub = event.data.object as Stripe.Subscription;
      await handleSubscriptionDeleted(sub);
      break;
    }
    case "invoice.paid": {
      await handleInvoicePaid(event.data.object as Stripe.Invoice);
      break;
    }
    case "invoice.payment_failed": {
      await handlePaymentFailed(event.data.object as Stripe.Invoice);
      break;
    }
    case "charge.refunded": {
      await handleChargeRefunded(event.data.object as Stripe.Charge, event.created);
      break;
    }
    default:
      log.info({ type: event.type }, "Unhandled Stripe event type");
  }
}

async function handleCheckoutCompleted(session: Stripe.Checkout.Session): Promise<void> {
  const companyId = session.metadata?.companyId;
  if (!companyId) {
    log.warn({ sessionId: session.id }, "Checkout session missing metadata");
    return;
  }

  const subscription = await storage.getSubscription(companyId);
  if (!subscription) {
    log.warn({ companyId }, "No subscription found for company");
    return;
  }

  const stripeClient = getStripe();
  if (stripeClient) await reconcileCheckout(stripeClient, session, subscription);
}

async function reconcileCheckout(
  stripeClient: Stripe,
  session: Stripe.Checkout.Session,
  subscription: Subscription
): Promise<CheckoutReconciliation> {
  const stripeSubscriptionId = stripeObjectId(session.subscription);
  if (
    // A delayed payment (bank debit) completes the session before the money arrives; access waits
    // for checkout.session.async_payment_succeeded.
    session.payment_status === "unpaid" ||
    !stripeSubscriptionId ||
    !subscription.stripeCustomerId ||
    stripeObjectId(session.customer) !== subscription.stripeCustomerId ||
    session.metadata?.companyId !== subscription.companyId
  ) {
    return "unresolved";
  }
  return reconcileStripeCheckout(
    stripeClient,
    subscription,
    stripeSubscriptionId,
    session.metadata
  );
}

function stripeObjectId(value: string | { id: string } | null | undefined) {
  return typeof value === "string" ? value : value?.id;
}

function stripeSubscriptionClosed(current: Stripe.Subscription) {
  return current.status === "canceled" || current.status === "incomplete_expired";
}

function stripeSubscriptionMatches(current: Stripe.Subscription, subscription: Subscription) {
  return (
    stripeObjectId(current.customer) === subscription.stripeCustomerId &&
    (!current.metadata?.companyId || current.metadata.companyId === subscription.companyId)
  );
}

async function recoverStripeSubscription(
  stripeClient: Stripe,
  subscription: Subscription,
  customerId: string
): Promise<boolean> {
  // A completed session can outlive the reservation lookup window.
  for await (const candidate of stripeClient.subscriptions.list({
    customer: customerId,
    status: "all",
  })) {
    if (stripeSubscriptionClosed(candidate)) continue;
    const result = await reconcileStripeCheckout(stripeClient, subscription, candidate.id);
    if (result === "applied") return true;
    if (result === "closed") continue;
    if (
      stripeSubscriptionMatches(candidate, subscription) &&
      (!candidate.metadata?.planId || !candidate.metadata?.billingCycle)
    ) {
      for await (const session of stripeClient.checkout.sessions.list({
        subscription: candidate.id,
      })) {
        if (
          session.mode === "subscription" &&
          session.status === "complete" &&
          session.metadata?.companyId === subscription.companyId &&
          stripeObjectId(session.customer) === customerId &&
          stripeObjectId(session.subscription) === candidate.id &&
          (await reconcileCheckout(stripeClient, session, subscription)) === "applied"
        ) {
          return true;
        }
      }
    }
    // An incomplete or unrecognized subscription must not lead to a second charge.
    throw checkoutInProgress();
  }
  return false;
}

type CheckoutReconciliation = "applied" | "closed" | "unresolved";

async function reconcileStripeCheckout(
  stripeClient: Stripe,
  subscription: Subscription,
  stripeSubscriptionId: string,
  checkoutMetadata?: Stripe.Metadata | null
): Promise<CheckoutReconciliation> {
  // A webhook that arrives during this Stripe read waits for linking to commit.
  let appliedEInvoice = false;
  const result = await storage.reconcileStripeSubscription<CheckoutReconciliation>(
    subscription,
    async (locked) => {
      if (locked.stripeSubscriptionId) {
        return {
          result: locked.stripeSubscriptionId === stripeSubscriptionId ? "applied" : "unresolved",
        };
      }

      const current = await stripeClient.subscriptions.retrieve(stripeSubscriptionId);
      if (current.id !== stripeSubscriptionId || !stripeSubscriptionMatches(current, locked)) {
        return { result: "unresolved" };
      }
      const item = current.items?.data?.[0];
      // Checkout metadata can still describe the old price after a portal plan change.
      const billedPlan = await planForStripePrice(item?.price?.id);
      const planId = billedPlan?.planId ?? (current.metadata?.planId || checkoutMetadata?.planId);
      const billingCycle =
        billedPlan?.billingCycle ??
        (current.metadata?.billingCycle || checkoutMetadata?.billingCycle);
      // The three plans (monthly or yearly) and the yearly-only E-invoicing package.
      const knownPlan =
        isCheckoutPlanId(planId) &&
        isBillingCycle(billingCycle) &&
        checkoutCycles(planId).includes(billingCycle);
      if (stripeSubscriptionClosed(current)) {
        return {
          result: "closed",
          data:
            knownPlan && !locked.stripeCheckoutCompleted
              ? { stripeCheckoutCompleted: true }
              : undefined,
        };
      }
      if (
        !knownPlan ||
        !["active", "trialing", "past_due", "unpaid", "paused"].includes(current.status)
      ) {
        return { result: "unresolved" };
      }

      appliedEInvoice = planId === EINVOICE_PLAN_ID;
      return {
        result: "applied",
        data: {
          ...subscriptionPlanChangeFields(planId, billingCycle),
          ...stripeSubscriptionState(current),
          stripeCheckoutCompleted: true,
          stripeSubscriptionId,
          seatCount: item?.quantity ?? locked.seatCount ?? 1,
          aiCreditsRemaining: PLAN_LIMITS[planId].aiCreditsRemaining,
          invoicesCreatedThisMonth: 0,
          receiptsCreatedThisMonth: 0,
          aiCreditsUsedThisMonth: 0,
          usagePeriodStart: new Date(),
        },
      };
    }
  );
  if (result === "applied" && appliedEInvoice) {
    // The document safeguard counts subscription years from the real subscription start.
    // Dynamic import: the allowance module reads the entitlement, which imports this file.
    const { anchorEInvoiceSubscription } = await import("./billing/einvoice-allowance");
    await anchorEInvoiceSubscription(subscription.companyId);
  } else if (result === "applied") {
    const { clearEInvoiceLastPlan } = await import("./billing/einvoice-allowance");
    await clearEInvoiceLastPlan(subscription.companyId);
  }
  return result ?? "unresolved";
}

function stripeSubscriptionState(sub: Stripe.Subscription) {
  // The pinned API version still sends the period bounds on the subscription itself.
  const subPeriod = sub as Stripe.Subscription & {
    current_period_start: number;
    current_period_end: number;
  };
  const status =
    sub.status === "active"
      ? "active"
      : sub.status === "trialing"
        ? "trialing"
        : sub.status === "past_due" || sub.status === "unpaid"
          ? "past_due"
          : sub.status === "canceled"
            ? "cancelled"
            : sub.status === "paused"
              ? "paused"
              : "active";

  return {
    status,
    trialEndsAt: sub.trial_end ? new Date(sub.trial_end * 1000) : null,
    cancelAtPeriodEnd: sub.cancel_at_period_end,
    currentPeriodStart: new Date(subPeriod.current_period_start * 1000),
    currentPeriodEnd: new Date(subPeriod.current_period_end * 1000),
  };
}

async function resolveWebhookSubscription(sub: Stripe.Subscription, includeUnlinked = false) {
  const companyId = sub.metadata?.companyId;
  const customerId = stripeObjectId(sub.customer);
  if (!customerId) return;
  if (!companyId) return storage.getSubscriptionByStripeIds(sub.id, customerId, includeUnlinked);

  const subscription = await storage.getSubscription(companyId);
  if (subscription?.stripeCustomerId === customerId) return subscription;
}

async function handleSubscriptionUpdated(sub: Stripe.Subscription): Promise<void> {
  const subscription = await resolveWebhookSubscription(sub, true);
  if (!subscription) return;

  const stripeClient = getStripe();
  if (!stripeClient) throw new Error("Stripe not configured");

  await reconcileLinkedStripeSubscription(stripeClient, subscription, sub.id);
}

async function reconcileLinkedStripeSubscription(
  stripeClient: Stripe,
  subscription: Subscription,
  stripeSubscriptionId: string
) {
  // Serialize the Stripe read and local write so overlapping deliveries cannot
  // commit their results in reverse order.
  const reconciled = await storage.reconcileStripeSubscription(subscription, async (locked) => {
    if (locked.stripeSubscriptionId !== stripeSubscriptionId) return { result: undefined };

    const current = await stripeClient.subscriptions.retrieve(stripeSubscriptionId);
    if (
      current.id !== stripeSubscriptionId ||
      !stripeSubscriptionMatches(current, locked) ||
      stripeSubscriptionClosed(current)
    ) {
      return { result: undefined };
    }
    const item = current.items.data[0];
    const plan = await planForStripePrice(item?.price?.id);
    const seats = item?.quantity ?? locked.seatCount ?? 1;
    return {
      result: {
        planId: plan?.planId ?? locked.planId,
        billingCycle: plan?.billingCycle ?? locked.billingCycle,
        seats,
      },
      data: {
        ...stripeSubscriptionState(current),
        ...(plan && subscriptionPlanChangeFields(plan.planId, plan.billingCycle)),
        seatCount: seats,
      },
    };
  });
  if (reconciled && isCheckoutPlanId(reconciled.planId)) {
    // A1: keep "the last paid plan was the E-invoicing package" in step with the plan applied.
    const allowance = await import("./billing/einvoice-allowance");
    if (reconciled.planId === EINVOICE_PLAN_ID) {
      await allowance.anchorEInvoiceSubscription(subscription.companyId);
    } else {
      await allowance.clearEInvoiceLastPlan(subscription.companyId);
    }
  }
  return reconciled;
}

async function handleSubscriptionDeleted(sub: Stripe.Subscription): Promise<void> {
  const subscription = await resolveWebhookSubscription(sub);
  if (!subscription) {
    const customerId = stripeObjectId(sub.customer);
    if (customerId && !sub.metadata?.companyId) {
      // Session-only recovery may link this subscription after the first lookup.
      const { rows } = await pq(
        `SELECT 1 FROM subscriptions WHERE stripe_customer_id = $1
           AND (stripe_subscription_id IS NULL OR stripe_subscription_id = $2) LIMIT 1`,
        [customerId, sub.id]
      );
      if (rows.length)
        throw new Error("Stripe subscription deletion arrived before recovery linked it");
    }
    return;
  }

  const downgraded = await storage.reconcileStripeSubscription(subscription, async (locked) => {
    // Checkout may have linked a replacement while this deletion was waiting.
    if (locked.stripeSubscriptionId && locked.stripeSubscriptionId !== sub.id) {
      return { result: false };
    }
    const now = new Date();
    const periodEnd = new Date(now);
    periodEnd.setFullYear(periodEnd.getFullYear() + 100);

    return {
      result: true,
      data: {
        ...subscriptionPlanChangeFields("free", "monthly"),
        status: "active",
        stripeSubscriptionId: null,
        stripeCheckoutCompleted: true,
        cancelAtPeriodEnd: false,
        currentPeriodStart: now,
        currentPeriodEnd: periodEnd,
        aiCreditsRemaining: PLAN_LIMITS.free.aiCreditsRemaining,
      },
    };
  });

  if (downgraded) {
    log.info({ companyId: subscription.companyId }, "Subscription cancelled, downgraded to free");
    // C2 growth ledger: the paying subscription ended and the company fell to free, so no payer
    // remains. Keyed on the Stripe subscription id (replays collapse); never throws.
    const endedAt = sub.ended_at ?? sub.canceled_at;
    await recordEntityLostSafe({
      companyId: subscription.companyId,
      source: "stripe",
      sourceRef: sub.id,
      occurredAt: endedAt ? new Date(endedAt * 1000) : new Date(),
      actor: "stripe-webhook",
    });
  }
}

// ─── Subscription invoices, dunning, referral rewards (W5-B, R19-11, R19-16) ──

/**
 * Tax and net as Stripe charged them on a subscription invoice. The invoice total is after any
 * discount and includes proration; the tax is whatever Stripe collected (zero when none). The net
 * is the total less that tax, so net + tax always equals the total Stripe charged.
 */
export function stripeInvoiceTaxFils(invoice: {
  tax?: number | null;
  total_tax_amounts?: Array<{ amount?: number | null }> | null;
  total_taxes?: Array<{ amount?: number | null }> | null;
}): number {
  const lines = invoice.total_tax_amounts ?? invoice.total_taxes;
  if (Array.isArray(lines)) return lines.reduce((sum, t) => sum + (t.amount ?? 0), 0);
  return invoice.tax ?? 0;
}

async function companyByStripeCustomer(customerId: string | null | undefined) {
  if (!customerId) return null;
  const { rows } = await pq<{
    company_id: string;
    plan_id: string;
    billing_cycle: string;
    seat_count: number;
  }>(
    `SELECT company_id, plan_id, billing_cycle, seat_count FROM subscriptions
      WHERE stripe_customer_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [customerId]
  );
  return rows[0] ?? null;
}

async function nextBillingNumber(kind: "invoice" | "receipt"): Promise<string> {
  const prefix = kind === "invoice" ? "MUH-INV" : "MUH-RCT";
  const year = new Date().getUTCFullYear();
  const { rows } = await pq<{ n: string }>(
    `SELECT count(*) + 1 AS n FROM billing_documents WHERE kind = $1 AND number LIKE $2`,
    [kind, `${prefix}-${year}-%`]
  );
  return `${prefix}-${year}-${String(rows[0]?.n ?? 1).padStart(6, "0")}`;
}

/**
 * Record a paid Stripe invoice as a tax invoice + receipt for
 * the customer, with the tax exactly as Stripe charged it (idempotent per Stripe invoice), clear dunning, and apply the
 * referral reward on the referred customer's first paid invoice.
 */
export async function recordPaidSubscriptionInvoice(invoice: {
  id: string;
  customer: string | null;
  total: number; // minor units (fils for AED), as Stripe charged it
  taxFils: number; // tax Stripe collected on the invoice; 0 when none
  discountFils?: number;
  currency: string;
  periodStart?: number | null;
  periodEnd?: number | null;
}): Promise<{ companyId: string; invoiceNumber: string } | null> {
  const sub = await companyByStripeCustomer(invoice.customer);
  if (!sub) {
    log.warn({ invoiceId: invoice.id }, "Paid invoice for unknown Stripe customer");
    return null;
  }
  const vatFils = invoice.taxFils;
  const netFils = invoice.total - vatFils;
  let invoiceNumber = "";
  for (const kind of ["invoice", "receipt"] as const) {
    const number = await nextBillingNumber(kind);
    const { rows } = await pq<{ number: string }>(
      `INSERT INTO billing_documents (company_id, kind, number, stripe_invoice_id, plan_id, billing_cycle,
          seat_count, period_start, period_end, subtotal_fils, vat_fils, discount_fils, total_fils,
          currency, status, paid_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'paid', now())
       ON CONFLICT (stripe_invoice_id, kind) WHERE stripe_invoice_id IS NOT NULL DO NOTHING
       RETURNING number`,
      [
        sub.company_id,
        kind,
        number,
        invoice.id,
        sub.plan_id,
        sub.billing_cycle,
        sub.seat_count ?? 1,
        invoice.periodStart ? new Date(invoice.periodStart * 1000) : null,
        invoice.periodEnd ? new Date(invoice.periodEnd * 1000) : null,
        netFils,
        vatFils,
        invoice.discountFils ?? 0,
        invoice.total,
        invoice.currency.toUpperCase(),
      ]
    );
    if (kind === "invoice") invoiceNumber = rows[0]?.number ?? "";
  }
  await pq(
    `UPDATE subscriptions SET dunning_stage = 0, last_payment_failed_at = NULL,
            status = CASE WHEN status = 'past_due' THEN 'active' ELSE status END, updated_at = now()
      WHERE company_id = $1`,
    [sub.company_id]
  );
  // A zero-total invoice (trial start) is not a paid conversion.
  if (invoice.total > 0) {
    await recordReferralConversion(sub.company_id, { stripeInvoiceId: invoice.id });
  }
  return { companyId: sub.company_id, invoiceNumber };
}

function customerIdOf(invoice: Stripe.Invoice): string | null {
  const c = invoice.customer as unknown;
  if (typeof c === "string") return c;
  return (c as { id?: string } | null)?.id ?? null;
}

async function handleInvoicePaid(invoice: Stripe.Invoice): Promise<void> {
  if (!invoice.id) return;
  const discount = (invoice.total_discount_amounts ?? []).reduce(
    (s: number, d: { amount?: number }) => s + (d.amount ?? 0),
    0
  );
  const recorded = await recordPaidSubscriptionInvoice({
    id: invoice.id,
    customer: customerIdOf(invoice),
    total: invoice.total ?? 0,
    taxFils: stripeInvoiceTaxFils(invoice as unknown as Parameters<typeof stripeInvoiceTaxFils>[0]),
    discountFils: discount,
    currency: invoice.currency ?? "aed",
    periodStart: invoice.period_start,
    periodEnd: invoice.period_end,
  });
  // C2 growth ledger: a cleared (non-zero) payment is activation evidence. Keyed on the Stripe
  // invoice id so replays of this or any other event for the invoice collapse to one row. Never
  // throws into the webhook: recordGrowthEventSafe logs and continues.
  if (recorded && (invoice.amount_paid ?? invoice.total ?? 0) > 0) {
    const paidAt = invoice.status_transitions?.paid_at;
    await recordGrowthEventSafe({
      idempotencyKey: `payment_cleared:stripe:${invoice.id}`,
      eventType: "payment_cleared",
      companyId: recorded.companyId,
      source: "stripe",
      sourceRef: invoice.id,
      occurredAt: paidAt ? new Date(paidAt * 1000) : new Date(),
      actor: "stripe-webhook",
      amountFils: invoice.amount_paid ?? invoice.total ?? null,
    });
  }
}

/**
 * C2 growth ledger: a FULL refund of a subscription invoice reverses its payment evidence. Stripe
 * sets `charge.refunded` only when the charge is fully refunded, so partial refunds are ignored.
 * The refund is matched to the activation's payment by the Stripe invoice id.
 */
async function handleChargeRefunded(charge: Stripe.Charge, eventCreated: number): Promise<void> {
  if (!charge.refunded) return;
  const rawInvoice = (charge as unknown as { invoice?: string | { id?: string } | null }).invoice;
  const invoiceId = typeof rawInvoice === "string" ? rawInvoice : (rawInvoice?.id ?? null);
  if (!invoiceId) {
    log.warn({ chargeId: charge.id }, "Refunded charge has no invoice; growth ledger not updated");
    return;
  }
  const { rows } = await pq<{ company_id: string }>(
    `SELECT company_id FROM billing_documents WHERE stripe_invoice_id = $1 LIMIT 1`,
    [invoiceId]
  );
  if (!rows[0]) return;
  await recordPaymentRefundedSafe({
    companyId: rows[0].company_id,
    source: "stripe",
    paymentRef: invoiceId,
    occurredAt: new Date(eventCreated * 1000),
    amountFils: charge.amount_refunded ?? null,
    actor: "stripe-webhook",
  });
}

const DUNNING_COPY = [
  {
    subject: "Payment failed for your Ticked subscription",
    body: "We could not charge your card for your Ticked subscription. We will retry automatically. Please update your payment method in Billing to avoid interruption.",
  },
  {
    subject: "Second notice: your Ticked payment is still outstanding",
    body: "Your subscription payment has failed again. Update your payment method in Billing so your plan stays active.",
  },
  {
    subject: "Final notice: your Ticked plan will be downgraded",
    body: "We have not been able to collect your subscription payment. If it stays unpaid, your company loses access to paid features and its books become read-only when Stripe ends the subscription.",
  },
];

/** Failed payment: past_due + escalating dunning email through the outbox (one per attempt). */
export async function recordPaymentFailure(invoice: {
  id: string;
  customer: string | null;
  attemptCount?: number | null;
}): Promise<{ companyId: string; stage: number; emailed: boolean } | null> {
  const sub = await companyByStripeCustomer(invoice.customer);
  if (!sub) return null;
  const { rows } = await pq<{ dunning_stage: number }>(
    `UPDATE subscriptions SET status = 'past_due',
            dunning_stage = LEAST(GREATEST(dunning_stage, $2::int), 3),
            last_payment_failed_at = now(), updated_at = now()
      WHERE company_id = $1 RETURNING dunning_stage`,
    [sub.company_id, Math.max(1, invoice.attemptCount ?? 1)]
  );
  const stage = rows[0]?.dunning_stage ?? 1;
  const { rows: to } = await pq<{ email: string | null }>(
    `SELECT COALESCE(c.contact_email, u.email) AS email
       FROM companies c
       LEFT JOIN company_users cu ON cu.company_id = c.id AND cu.role = 'owner'
       LEFT JOIN users u ON u.id = cu.user_id
      WHERE c.id = $1 LIMIT 1`,
    [sub.company_id]
  );
  const email = to[0]?.email;
  if (email) {
    const copy = DUNNING_COPY[Math.min(stage, DUNNING_COPY.length) - 1];
    await enqueueEmail({
      to: email,
      subject: copy.subject,
      html: `<p>${copy.body}</p>`,
      text: copy.body,
      companyId: sub.company_id,
      category: "billing_dunning",
      idempotencyKey: `dunning:${invoice.id}:${invoice.attemptCount ?? stage}`,
    });
  }
  return { companyId: sub.company_id, stage, emailed: !!email };
}

async function handlePaymentFailed(invoice: Stripe.Invoice): Promise<void> {
  if (!invoice.id) return;
  await recordPaymentFailure({
    id: invoice.id,
    customer: customerIdOf(invoice),
    attemptCount: invoice.attempt_count,
  });
}

interface PendingReferral {
  id: string;
  status: string;
  referral_code_id: string;
  referrer_id: string;
  referee_reward_amount: string | null;
  referrer_reward_amount: string | null;
  referee_reward_type: string | null;
}

/**
 * T-029: a referral is rewardable only if it was recorded before the company's first paid
 * subscription invoice (`currentInvoiceId` is the invoice being processed and does not count
 * as earlier). An existing paying customer who posts a code later therefore earns nothing.
 */
async function pendingReferralForCompany(
  companyId: string,
  currentInvoiceId: string | null = null
): Promise<PendingReferral | null> {
  const { rows } = await pq<PendingReferral>(
    `SELECT r.id, r.status, r.referral_code_id, r.referrer_id, r.referee_reward_amount, r.referrer_reward_amount,
            rc.referee_reward_type
       FROM referrals r
       JOIN referral_codes rc ON rc.id = r.referral_code_id
       JOIN company_users cu ON cu.company_id = $1 AND cu.role = 'owner'
       JOIN users u ON u.id = cu.user_id
      WHERE (r.status IN ('pending', 'signed_up', 'qualified')
             OR (r.status = 'unverified' AND u.email_verified = true))
        AND (r.referee_id = u.id
             OR (r.referee_id IS NULL AND lower(r.referee_email) = lower(u.email)))
        AND r.referrer_id <> u.id
        AND (r.expires_at IS NULL OR r.expires_at > now())
        AND NOT EXISTS (
          SELECT 1 FROM billing_documents bd
           WHERE bd.company_id = $1 AND bd.kind = 'invoice' AND bd.status = 'paid'
             AND COALESCE(bd.paid_at, bd.issued_at) <= r.created_at
             AND ($2::text IS NULL OR bd.stripe_invoice_id IS DISTINCT FROM $2::text))
      ORDER BY (r.referee_id IS NOT NULL) DESC, r.created_at ASC LIMIT 1`,
    [companyId, currentInvoiceId]
  );
  return rows[0] ?? null;
}

/** Percent-off coupon for a referred company's first checkout. */
async function refereeCouponFor(companyId: string): Promise<string | null> {
  const stripeClient = getStripe();
  const referral = await pendingReferralForCompany(companyId);
  if (!stripeClient || !referral || referral.referee_reward_type !== "discount") return null;
  const pct = Number(referral.referee_reward_amount ?? 0);
  if (!(pct > 0 && pct <= 100)) return null;
  const coupon = await stripeClient.coupons.create({
    percent_off: pct,
    duration: "once",
    name: `Referral ${pct}% off first invoice`,
    metadata: { referralId: referral.id, companyId },
  });
  return coupon.id;
}

/**
 * Conversion = the referred customer's first paid subscription invoice.
 * Records both rewards in billing_credits (idempotent per referral and
 * beneficiary). The referrer's credit is applied as a Stripe customer
 * balance credit when Stripe is configured and the referrer's company has a
 * Stripe customer; otherwise it stays `ledgered` for manual application.
 */
export async function recordReferralConversion(
  companyId: string,
  opts: { stripeInvoiceId?: string | null } = {}
): Promise<{ referralId: string; credits: number } | null> {
  const referral = await pendingReferralForCompany(companyId, opts.stripeInvoiceId ?? null);
  if (!referral) return null;
  const stripeClient = getStripe();
  const { rows: owner } = await pq<{ user_id: string }>(
    `SELECT user_id FROM company_users WHERE company_id = $1 AND role = 'owner' LIMIT 1`,
    [companyId]
  );
  let credits = 0;

  // Referee: percent off the first invoice (applied by the checkout coupon when Stripe is live).
  const refereeValue = Number(referral.referee_reward_amount ?? 0);
  if (refereeValue > 0) {
    const discount = referral.referee_reward_type === "discount";
    const status = stripeClient && opts.stripeInvoiceId ? "applied_stripe" : "ledgered";
    const res = await pq(
      `INSERT INTO billing_credits (company_id, user_id, referral_id, beneficiary, kind, percent_off,
          amount_fils, status, stripe_ref, note, applied_at)
       VALUES ($1, $2, $3, 'referee', $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (referral_id, beneficiary) WHERE referral_id IS NOT NULL DO NOTHING`,
      [
        companyId,
        owner[0]?.user_id ?? null,
        referral.id,
        discount ? "percent_off" : "credit",
        discount ? refereeValue : null,
        discount ? 0 : Math.round(refereeValue * 100),
        status,
        opts.stripeInvoiceId ?? null,
        "Referral welcome reward on the first paid invoice",
        status === "applied_stripe" ? new Date() : null,
      ]
    );
    credits += res.rowCount;
  }

  // Referrer: fixed AED credit on their own subscription.
  const referrerFils = Math.round(Number(referral.referrer_reward_amount ?? 0) * 100);
  if (referrerFils > 0) {
    const { rows: refCo } = await pq<{ company_id: string; stripe_customer_id: string | null }>(
      `SELECT s.company_id, s.stripe_customer_id FROM company_users cu
         JOIN subscriptions s ON s.company_id = cu.company_id
        WHERE cu.user_id = $1 AND cu.role = 'owner' ORDER BY s.stripe_customer_id NULLS LAST LIMIT 1`,
      [referral.referrer_id]
    );
    const customer = refCo[0]?.stripe_customer_id;
    // Claim the row first as `ledgered` (the existing pending state; no new column or migration).
    // Only the call that actually inserted it may apply the Stripe credit, so a webhook retry or a
    // concurrent duplicate finds the claim and never touches Stripe a second time.
    const res = await pq(
      `INSERT INTO billing_credits (company_id, user_id, referral_id, beneficiary, kind, amount_fils,
          status, stripe_ref, note, applied_at)
       VALUES ($1, $2, $3, 'referrer', 'credit', $4, 'ledgered', NULL, $5, NULL)
       ON CONFLICT (referral_id, beneficiary) WHERE referral_id IS NOT NULL DO NOTHING`,
      [
        refCo[0]?.company_id ?? null,
        referral.referrer_id,
        referral.id,
        referrerFils,
        "Referral reward: a customer you referred started a paid plan",
      ]
    );
    if (res.rowCount === 0) {
      // Already claimed by an earlier attempt. Never retry Stripe here; flag a stuck claim.
      const { rows: existing } = await pq<{ status: string; stripe_ref: string | null }>(
        `SELECT status, stripe_ref FROM billing_credits
          WHERE referral_id = $1 AND beneficiary = 'referrer'`,
        [referral.id]
      );
      if (existing[0]?.status === "ledgered" && !existing[0].stripe_ref) {
        log.warn(
          { referralId: referral.id },
          "Referral credit is ledgered and not applied in Stripe; needs manual application"
        );
      }
    } else if (stripeClient && customer) {
      let txnId: string | null = null;
      try {
        // The idempotency key also protects a crash between this call and the update below.
        const txn = await stripeClient.customers.createBalanceTransaction(
          customer,
          {
            amount: -referrerFils,
            currency: "aed",
            description: `Referral reward (${referral.id})`,
          },
          { idempotencyKey: `referral-reward:${referral.id}:referrer` }
        );
        txnId = txn.id;
      } catch (err) {
        log.warn({ err, referralId: referral.id }, "Stripe credit failed; reward ledgered");
      }
      if (txnId) {
        try {
          await pq(
            `UPDATE billing_credits SET status = 'applied_stripe', stripe_ref = $2, applied_at = now()
              WHERE referral_id = $1 AND beneficiary = 'referrer'`,
            [referral.id, txnId]
          );
        } catch (err) {
          // The money is already credited in Stripe; do not apply it again manually.
          log.error(
            { err, referralId: referral.id, stripeTransactionId: txnId },
            "Referral credit applied in Stripe, row not marked"
          );
        }
      }
    }
    credits += res.rowCount;
  }

  // T-604: only the call that actually moves the referral to `rewarded` may bump the counters;
  // a concurrent or replayed delivery matches no row and must not double-count.
  const flipped = await pq(
    `UPDATE referrals SET status = 'rewarded', qualified_at = COALESCE(qualified_at, now()),
            rewarded_at = now(), referee_reward_status = 'credited', referrer_reward_status = 'credited',
            referee_id = COALESCE(referee_id, $2)
      WHERE id = $1 AND status <> 'rewarded'`,
    [referral.id, owner[0]?.user_id ?? null]
  );
  if (flipped.rowCount === 0) return { referralId: referral.id, credits };
  // An `unverified` row was never counted in total_referrals; count it now so successful <= total.
  await pq(
    `UPDATE referral_codes SET successful_referrals = successful_referrals + 1,
            total_referrals = total_referrals + $3,
            total_rewards_earned = total_rewards_earned + $2
      WHERE id = $1`,
    [referral.referral_code_id, referrerFils / 100, referral.status === "unverified" ? 1 : 0]
  );
  return { referralId: referral.id, credits };
}
