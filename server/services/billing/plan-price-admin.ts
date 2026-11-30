/*
 * Admin Pricing panel service (A1): record a new plan price and read the panel's overview.
 * NR platform admins only (the routes sit behind authMiddleware + adminMiddleware).
 *
 * A change is one append-only plan_prices row plus one audit row, written in the same
 * transaction. Admins create the Stripe price themselves (this code never creates Stripe objects):
 * when a Stripe key is configured the price id is fetched and its amount, currency and interval
 * must match the entered figure, otherwise the change is refused; with no key the id is stored
 * as "not verified".
 *
 * Existing subscribers are NOT migrated. A subscription keeps the Stripe price (and so the amount)
 * it is on; a price change reaches it only when its plan or cycle is changed through checkout or
 * the portal, which bill the then-current price. The old Stripe price ids stay in the history so
 * webhooks keep mapping those subscriptions to their plan and cycle.
 */
import type { Request } from "express";
import { db } from "../../db";
import { storage } from "../../storage";
import { DomainError } from "../../errors";
import { MoneyError, toFils } from "../../../shared/money";
import type { AdminPlanPriceBody } from "../../../shared/validators/admin";
import type { PlanPriceRow } from "../../../shared/schema";
import { recordAudit } from "../audit.service";
import { getStripe } from "../stripe.service";
import {
  PRICE_SLOTS,
  currentPrices,
  invalidatePlanPrices,
  isPriceSlot,
  priceHistory,
  slotHasCheckout,
  slotsUsingStripePrice,
} from "./plan-prices";

/** A sanity ceiling on one price (AED): a typo guard, not a business rule. */
const MAX_PRICE_FILS = 100_000_000; // AED 1,000,000

export type StripeVerification = "verified" | "not_verified";

/**
 * Check a Stripe price against the entered amount. With no Stripe key the id is stored unverified;
 * with a key, a missing price or a mismatch (amount, currency, interval) is refused.
 */
export async function verifyStripePrice(
  priceId: string,
  amountFils: number,
  cycle: "monthly" | "yearly"
): Promise<StripeVerification> {
  const stripe = getStripe();
  if (!stripe) return "not_verified";
  let price;
  try {
    price = await stripe.prices.retrieve(priceId);
  } catch (err) {
    throw new DomainError(
      "PLAN_PRICE_STRIPE_NOT_FOUND",
      422,
      { stripePriceId: priceId },
      `Stripe could not find price ${priceId}: ${(err as Error).message}`
    );
  }
  const interval = price.recurring?.interval;
  const problems: string[] = [];
  if (price.unit_amount !== amountFils) {
    problems.push(`amount ${price.unit_amount ?? "none"} fils, expected ${amountFils}`);
  }
  if (price.currency?.toLowerCase() !== "aed") problems.push(`currency ${price.currency}`);
  const wantInterval = cycle === "yearly" ? "year" : "month";
  if (interval !== wantInterval || (price.recurring?.interval_count ?? 1) !== 1) {
    problems.push(`interval ${interval ?? "one-time"}, expected ${wantInterval}`);
  }
  if (price.active === false) problems.push("the price is archived in Stripe");
  // Prices are shown and charged excluding VAT. An inclusive Stripe price would take the VAT out
  // of the amount; an unspecified one follows the account default, which is only safe while
  // Stripe adds tax itself (it is then "exclusive" in practice), so with automatic tax on it must
  // say "exclusive". Without automatic tax "unspecified" is accepted: the repo's own prices and
  // test fixtures leave tax_behavior unset and the invoice VAT is computed by the ledger.
  const taxBehavior = price.tax_behavior;
  if (taxBehavior === "inclusive") {
    problems.push("tax behavior is inclusive, expected exclusive (prices are excluding VAT)");
  } else if (process.env.STRIPE_AUTOMATIC_TAX === "true" && taxBehavior !== "exclusive") {
    problems.push(`tax behavior is ${taxBehavior ?? "unspecified"}, expected exclusive`);
  }
  if (problems.length) {
    throw new DomainError(
      "PLAN_PRICE_STRIPE_MISMATCH",
      422,
      { stripePriceId: priceId, problems },
      `Stripe price ${priceId} does not match: ${problems.join("; ")}`
    );
  }
  return "verified";
}

function invalid(code: string, message: string, details?: unknown): DomainError {
  return new DomainError(code, 422, details, message);
}

/** The row a valid request would append (no database access), or a DomainError. */
export function planPriceRowFor(body: AdminPlanPriceBody, now: Date) {
  if (!isPriceSlot(body.planId, body.billingCycle)) {
    throw invalid(
      "PLAN_PRICE_INVALID_CYCLE",
      `${body.planId} has no ${body.billingCycle} price (Managed is monthly, E-invoicing is yearly).`
    );
  }
  let amountFils: number;
  try {
    amountFils = toFils(body.amountAed);
  } catch (err) {
    throw invalid("PLAN_PRICE_INVALID_AMOUNT", (err as MoneyError).message);
  }
  if (amountFils <= 0 || amountFils > MAX_PRICE_FILS) {
    throw invalid(
      "PLAN_PRICE_INVALID_AMOUNT",
      "The amount must be above zero and below AED 1,000,000."
    );
  }
  const checkout = slotHasCheckout(body.planId);
  const stripePriceId = body.stripePriceId ?? null;
  if (checkout && !stripePriceId) {
    throw invalid(
      "PLAN_PRICE_STRIPE_ID_REQUIRED",
      "A Stripe price id is required: create the price in Stripe first and paste its id."
    );
  }
  if (!checkout && stripePriceId) {
    throw invalid(
      "PLAN_PRICE_STRIPE_ID_NOT_ALLOWED",
      "Managed is a display price: it has no Stripe price."
    );
  }
  const effectiveFrom = body.effectiveFrom ? new Date(body.effectiveFrom) : now;
  // One minute of slack for "now" typed into a form; a real past date would rewrite history.
  if (effectiveFrom.getTime() < now.getTime() - 60_000) {
    throw invalid("PLAN_PRICE_PAST_EFFECTIVE_DATE", "The effective date cannot be in the past.");
  }
  return {
    planId: body.planId,
    billingCycle: body.billingCycle,
    amountFils,
    stripePriceId,
    effectiveFrom: effectiveFrom.getTime() < now.getTime() ? now : effectiveFrom,
  };
}

export interface RecordedPlanPrice {
  row: PlanPriceRow;
  previous: { amountFils: number; stripePriceId: string | null } | null;
  verification: StripeVerification | "not_applicable";
}

/** Append one price row and its audit row in one transaction. */
export async function recordPlanPrice(
  body: AdminPlanPriceBody,
  actor: { id: string; email: string },
  req?: Request
): Promise<RecordedPlanPrice> {
  const now = new Date();
  const planned = planPriceRowFor(body, now);
  const before = (await currentPrices()).find(
    (c) => c.planId === planned.planId && c.cycle === planned.billingCycle
  );
  if (planned.stripePriceId) {
    // One Stripe price id, one (plan, cycle): webhooks map a subscription to its plan by this id.
    const clash = (await slotsUsingStripePrice(planned.stripePriceId)).find(
      (s) => s.planId !== planned.planId || s.cycle !== planned.billingCycle
    );
    if (clash) {
      throw new DomainError(
        "PLAN_PRICE_STRIPE_ID_IN_USE",
        422,
        { stripePriceId: planned.stripePriceId, planId: clash.planId, billingCycle: clash.cycle },
        `Stripe price ${planned.stripePriceId} is already used by ${clash.planId} (${clash.cycle}).`
      );
    }
  }
  const verification = planned.stripePriceId
    ? await verifyStripePrice(planned.stripePriceId, planned.amountFils, planned.billingCycle)
    : "not_applicable";

  const row = await db.transaction(async (tx) => {
    const executor = tx as unknown as typeof db;
    const inserted = await storage.insertPlanPrice(
      {
        planId: planned.planId,
        billingCycle: planned.billingCycle,
        amountFils: planned.amountFils,
        currency: "AED",
        stripePriceId: planned.stripePriceId,
        stripeVerified: verification === "verified",
        effectiveFrom: planned.effectiveFrom,
        createdAt: now,
        createdBy: actor.id,
        createdByEmail: actor.email,
        reason: body.reason,
      },
      executor
    );
    await recordAudit({
      userId: actor.id,
      action: "billing.plan_price_set",
      entityType: "plan_price",
      entityId: inserted.id,
      before: before
        ? {
            planId: before.planId,
            billingCycle: before.cycle,
            amountFils: before.amountFils,
            stripePriceId: before.stripePriceId,
            source: before.source,
          }
        : null,
      after: {
        planId: inserted.planId,
        billingCycle: inserted.billingCycle,
        amountFils: inserted.amountFils,
        stripePriceId: inserted.stripePriceId,
        stripeVerified: inserted.stripeVerified,
        effectiveFrom: inserted.effectiveFrom.toISOString(),
      },
      extra: { reason: body.reason },
      req,
      tx: executor,
      required: true,
    });
    return inserted;
  });
  invalidatePlanPrices();
  return {
    row,
    previous: before
      ? { amountFils: before.amountFils, stripePriceId: before.stripePriceId }
      : null,
    verification,
  };
}

export interface PricingWarning {
  planId: string;
  cycle: "monthly" | "yearly";
  code: "NO_STRIPE_PRICE_ID" | "STRIPE_NOT_VERIFIED";
}

/** The panel's data: current prices, scheduled changes and warnings. */
export async function pricingOverview() {
  const prices = await currentPrices();
  const stripeConfigured = !!getStripe();
  const warnings: PricingWarning[] = [];
  for (const p of prices) {
    if (!slotHasCheckout(p.planId)) continue;
    if (!p.stripePriceId) {
      warnings.push({ planId: p.planId, cycle: p.cycle, code: "NO_STRIPE_PRICE_ID" });
    } else if (!p.stripeVerified) {
      warnings.push({ planId: p.planId, cycle: p.cycle, code: "STRIPE_NOT_VERIFIED" });
    }
  }
  return {
    currency: "AED" as const,
    stripeConfigured,
    slots: PRICE_SLOTS,
    prices,
    warnings,
  };
}

/** History of one plan and cycle for the panel (who, when, old to new, reason), newest first. */
export async function pricingHistory(planId: string, cycle: string) {
  if (!isPriceSlot(planId, cycle)) {
    throw new DomainError("PLAN_PRICE_UNKNOWN_SLOT", 404);
  }
  const rows = await priceHistory(planId, cycle);
  // Each row's "old" value is the row before it in time.
  const oldestFirst = [...rows].reverse();
  const withOld = oldestFirst.map((r, i) => ({
    id: r.id,
    planId: r.planId,
    billingCycle: r.billingCycle,
    amountFils: r.amountFils,
    previousAmountFils: i > 0 ? oldestFirst[i - 1].amountFils : null,
    stripePriceId: r.stripePriceId,
    stripeVerified: r.stripeVerified,
    effectiveFrom: r.effectiveFrom.toISOString(),
    createdAt: r.createdAt.toISOString(),
    createdBy: r.createdBy,
    createdByEmail: r.createdByEmail,
    reason: r.reason,
  }));
  return withOld.reverse();
}
