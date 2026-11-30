/*
 * THE plan price resolver (A1). Every server consumer reads prices here and nowhere else: the
 * public catalog (GET /api/billing/plans, the pricing and compare pages), the subscription page,
 * checkout (amount and Stripe price id), the Stripe webhook / reconcile price-id map, emails and
 * the marketing metadata that is rendered on the server.
 *
 * Failure: the defaults apply only for a table that was READ and had no row. If the table cannot be
 * read, the last snapshot keeps being served (marked expired, retried every few seconds); with no
 * snapshot ever loaded the resolver throws 503 PLAN_PRICES_UNAVAILABLE and the shared book stays
 * empty, so the catalog, checkout and emails refuse and pages show "prices unavailable" instead of
 * printing a price the owner may have changed. An invalidation (admin change) expires the snapshot
 * and bumps a generation counter, so a read already in flight never stores pre-commit rows.
 *
 * Source of truth: `plan_prices` (append-only, audited, admin Pricing panel). The current price of
 * a plan and cycle is its latest row with effective_from <= now (ties: the later created row). With
 * no row the defaults in shared/plan-price-defaults.ts apply (and the Stripe price id comes from
 * the STRIPE_PRICE_<PLAN>_<CYCLE> environment variable). Rows are cached for 60 seconds and the
 * cache is dropped on every change (other instances catch up within the TTL); a future-dated row
 * shortens the TTL so it takes effect at its date.
 *
 * The resolver also fills the shared price book (shared/plan-prices.ts) that the synchronous
 * helpers in shared/plans.ts read, so a request that awaited `ensurePriceBook()` sees one
 * consistent set of prices on every page.
 *
 * Existing subscribers are NOT migrated: a subscription keeps the Stripe price (and amount) it
 * subscribed to until it is changed through checkout or the portal; webhooks map its old Stripe
 * price id back to the plan and cycle from the history kept here.
 */
import {
  BOOK_PLAN_IDS,
  setPriceBook,
  type BookPlanId,
  type PriceBook,
} from "../../../shared/plan-prices";
import { defaultPriceBook } from "../../../shared/plan-price-defaults";
import {
  CHECKOUT_PLAN_IDS,
  EINVOICE_PLAN_ID,
  MANAGED_PLAN_ID,
  type BillingCycle,
} from "../../../shared/plans";
import { filsToNumber, toFils } from "../../../shared/money";
import type { PlanPriceRow } from "../../../shared/schema";
import { createLogger } from "../../config/logger";
import { DomainError } from "../../errors";

const log = createLogger("plan-prices");

export type PricedPlanId = BookPlanId | typeof MANAGED_PLAN_ID | typeof EINVOICE_PLAN_ID;

/** Every (plan, cycle) that has a price, in display order. */
export const PRICE_SLOTS: ReadonlyArray<{ planId: PricedPlanId; cycle: BillingCycle }> = [
  ...BOOK_PLAN_IDS.flatMap((planId) => [
    { planId, cycle: "monthly" as const },
    { planId, cycle: "yearly" as const },
  ]),
  { planId: MANAGED_PLAN_ID, cycle: "monthly" },
  { planId: EINVOICE_PLAN_ID, cycle: "yearly" },
];

export function isPriceSlot(planId: string, cycle: string): boolean {
  return PRICE_SLOTS.some((s) => s.planId === planId && s.cycle === cycle);
}

/** Slots that can be bought online (a Stripe price is required); Managed is display-only. */
export function slotHasCheckout(planId: string): boolean {
  return (CHECKOUT_PLAN_IDS as readonly string[]).includes(planId);
}

/**
 * Environment defaults for Stripe price ids: STRIPE_PRICE_<PLAN>_<CYCLE>. The object is mutable on
 * purpose (stripe.service re-exports it and tests set ids on it); a plan_prices row wins over it.
 */
export const PLAN_PRICE_MAP: Record<
  string,
  Record<string, string | undefined>
> = Object.fromEntries(
  CHECKOUT_PLAN_IDS.map((id) => [
    id,
    Object.fromEntries(
      (id === EINVOICE_PLAN_ID ? (["yearly"] as const) : (["monthly", "yearly"] as const)).map(
        (cycle) => [cycle, process.env[`STRIPE_PRICE_${id.toUpperCase()}_${cycle.toUpperCase()}`]]
      )
    ),
  ])
);

export interface CurrentPrice {
  planId: PricedPlanId;
  cycle: BillingCycle;
  amountFils: number;
  amountAed: number;
  currency: "AED";
  stripePriceId: string | null;
  stripeVerified: boolean;
  /** database = a plan_prices row; default = shared/plan-price-defaults.ts */
  source: "database" | "default";
  effectiveFrom: string | null;
  /** Online checkout is possible only with a Stripe price id. */
  checkout: boolean;
  /** The soonest scheduled (future-dated) change for this slot, if any. */
  nextChange: { effectiveFrom: string; amountFils: number } | null;
}

interface Snapshot {
  rows: PlanPriceRow[];
  current: CurrentPrice[];
  book: PriceBook;
  expiresAt: number;
}

const TTL_MS = 60_000;
/** How long a stale snapshot keeps being served after a failed reload, before the next retry. */
const STALE_RETRY_MS = 5_000;
let snapshot: Snapshot | null = null;
let inflight: Promise<Snapshot> | null = null;
/** Bumped by every invalidation: a load that started before it must not store its rows. */
let generation = 0;

function defaultSlotFils(book: PriceBook, planId: PricedPlanId, cycle: BillingCycle): number {
  if (planId === MANAGED_PLAN_ID) return toFils(book.managedFromMonthly);
  if (planId === EINVOICE_PLAN_ID) return toFils(book.einvoiceYearly);
  return toFils(book[planId][cycle]);
}

const stripeIdFromEnv = (planId: string, cycle: string): string | null =>
  PLAN_PRICE_MAP[planId]?.[cycle] || null;

const newestFirst = (a: PlanPriceRow, b: PlanPriceRow) =>
  b.effectiveFrom.getTime() - a.effectiveFrom.getTime() ||
  b.createdAt.getTime() - a.createdAt.getTime();

/** Pure: the current price of every slot at `now`, from the full row history. */
export function computeCurrent(rows: readonly PlanPriceRow[], now: Date): CurrentPrice[] {
  const defaults = defaultPriceBook();
  return PRICE_SLOTS.map(({ planId, cycle }) => {
    const slotRows = rows
      .filter((r) => r.planId === planId && r.billingCycle === cycle)
      .sort(newestFirst);
    const cur = slotRows.find((r) => r.effectiveFrom.getTime() <= now.getTime());
    const future = slotRows
      .filter((r) => r.effectiveFrom.getTime() > now.getTime())
      .sort((a, b) => a.effectiveFrom.getTime() - b.effectiveFrom.getTime())[0];
    const nextChange = future
      ? { effectiveFrom: future.effectiveFrom.toISOString(), amountFils: future.amountFils }
      : null;
    if (cur) {
      return {
        planId,
        cycle,
        amountFils: cur.amountFils,
        amountAed: filsToNumber(cur.amountFils),
        currency: "AED" as const,
        stripePriceId: cur.stripePriceId ?? null,
        stripeVerified: cur.stripeVerified,
        source: "database" as const,
        effectiveFrom: cur.effectiveFrom.toISOString(),
        checkout: slotHasCheckout(planId) && !!cur.stripePriceId,
        nextChange,
      };
    }
    const amountFils = defaultSlotFils(defaults, planId, cycle);
    const stripePriceId = stripeIdFromEnv(planId, cycle);
    return {
      planId,
      cycle,
      amountFils,
      amountAed: filsToNumber(amountFils),
      currency: "AED" as const,
      stripePriceId,
      stripeVerified: false,
      source: "default" as const,
      effectiveFrom: null,
      checkout: slotHasCheckout(planId) && !!stripePriceId,
      nextChange,
    };
  });
}

export function bookFromCurrent(current: readonly CurrentPrice[]): PriceBook {
  const get = (planId: PricedPlanId, cycle: BillingCycle) =>
    current.find((c) => c.planId === planId && c.cycle === cycle)!.amountAed;
  return {
    starter: { monthly: get("starter", "monthly"), yearly: get("starter", "yearly") },
    professional: {
      monthly: get("professional", "monthly"),
      yearly: get("professional", "yearly"),
    },
    enterprise: { monthly: get("enterprise", "monthly"), yearly: get("enterprise", "yearly") },
    managedFromMonthly: get(MANAGED_PLAN_ID, "monthly"),
    einvoiceYearly: get(EINVOICE_PLAN_ID, "yearly"),
  };
}

function build(rows: PlanPriceRow[], now: Date): Snapshot {
  const current = computeCurrent(rows, now);
  const nextFuture = rows
    .map((r) => r.effectiveFrom.getTime())
    .filter((t) => t > now.getTime())
    .sort((a, b) => a - b)[0];
  const expiresAt = Math.min(now.getTime() + TTL_MS, nextFuture ?? Infinity);
  return { rows, current, book: bookFromCurrent(current), expiresAt };
}

async function load(): Promise<Snapshot> {
  // Imported lazily so shared and unit code that never touches the database does not load it.
  const { storage } = await import("../../storage");
  for (;;) {
    const startedAt = generation;
    const rows = await storage.listPlanPrices();
    // An admin change committed while this read was in flight: these rows may pre-date it. Read
    // again instead of storing them (a stale book would publish the superseded price).
    if (startedAt !== generation) continue;
    const fresh = build(rows, new Date());
    snapshot = fresh;
    setPriceBook(fresh.book);
    return fresh;
  }
}

async function snap(): Promise<Snapshot> {
  if (snapshot && snapshot.expiresAt > Date.now()) return snapshot;
  if (!inflight) {
    const started: Promise<Snapshot> = load()
      .catch((err: unknown) => {
        log.error({ err: (err as Error).message }, "plan price load failed");
        // Prices that loaded once are kept (marked expired, retried shortly) when the database is
        // unreachable. With no snapshot ever loaded there is nothing true to serve: fail closed,
        // never the defaults, which an owner may have changed (checkout, the catalog and emails
        // refuse until the database answers).
        if (!snapshot) {
          throw new DomainError(
            "PLAN_PRICES_UNAVAILABLE",
            503,
            undefined,
            "Plan prices are temporarily unavailable"
          );
        }
        snapshot.expiresAt = Date.now() + STALE_RETRY_MS;
        return snapshot;
      })
      .finally(() => {
        if (inflight === started) inflight = null;
      });
    inflight = started;
  }
  return inflight;
}

/**
 * Mark the cache expired (after an admin change, and in tests) so the next read reloads. The last
 * snapshot is kept, not dropped: if that reload fails it is still the best true answer. A load
 * already in flight is told to discard what it read.
 */
export function invalidatePlanPrices(): void {
  generation += 1;
  inflight = null;
  if (snapshot) snapshot.expiresAt = 0;
}

/** Test seam: forget everything, as a cold start does (no snapshot ever loaded). */
export function resetPlanPricesForTests(): void {
  generation += 1;
  inflight = null;
  snapshot = null;
}

/** Refresh the shared price book (cached, cheap): await before any synchronous price read. */
export async function ensurePriceBook(): Promise<PriceBook> {
  return (await snap()).book;
}

/** Default-source prices read the environment Stripe ids live (they are mutable, see above). */
function live(c: CurrentPrice): CurrentPrice {
  if (c.source !== "default") return c;
  const stripePriceId = stripeIdFromEnv(c.planId, c.cycle);
  return { ...c, stripePriceId, checkout: slotHasCheckout(c.planId) && !!stripePriceId };
}

/** The current price of every slot. */
export async function currentPrices(): Promise<CurrentPrice[]> {
  return (await snap()).current.map(live);
}

export async function currentPrice(
  planId: string,
  cycle: string
): Promise<CurrentPrice | undefined> {
  const found = (await snap()).current.find((c) => c.planId === planId && c.cycle === cycle);
  return found && live(found);
}

/** Full append-only history of one slot, newest first. */
export async function priceHistory(planId: string, cycle: string): Promise<PlanPriceRow[]> {
  return (await snap()).rows
    .filter((r) => r.planId === planId && r.billingCycle === cycle)
    .sort(newestFirst);
}

/**
 * The Stripe price id to bill for a plan and cycle: the current price's, else the environment
 * default. Null when none is set (checkout must then refuse).
 */
export async function stripePriceIdFor(planId: string, cycle: string): Promise<string | null> {
  const cur = await currentPrice(planId, cycle);
  if (cur) return cur.stripePriceId;
  return stripeIdFromEnv(planId, cycle);
}

/**
 * Every (plan, cycle) slot a Stripe price id is recorded on: any plan_prices row in the history
 * and the environment defaults. One id belongs to one slot (planForStripePrice maps by id, so a
 * shared id could map an Enterprise subscriber to Professional); the admin panel refuses a clash.
 */
export async function slotsUsingStripePrice(
  priceId: string
): Promise<Array<{ planId: string; cycle: BillingCycle }>> {
  const { rows } = await snap();
  const found = new Map<string, { planId: string; cycle: BillingCycle }>();
  for (const r of rows) {
    if (r.stripePriceId === priceId) {
      found.set(`${r.planId}/${r.billingCycle}`, {
        planId: r.planId,
        cycle: r.billingCycle as BillingCycle,
      });
    }
  }
  for (const [planId, cycles] of Object.entries(PLAN_PRICE_MAP)) {
    for (const [cycle, id] of Object.entries(cycles)) {
      if (id === priceId) found.set(`${planId}/${cycle}`, { planId, cycle: cycle as BillingCycle });
    }
  }
  return [...found.values()];
}

/**
 * Map a Stripe price id back to a plan and cycle. Accepts the current price ids AND every
 * historical one (an existing subscriber keeps the price id it subscribed to) plus the
 * environment defaults.
 */
export async function planForStripePrice(
  priceId: string | undefined | null
): Promise<{ planId: string; billingCycle: BillingCycle } | undefined> {
  if (!priceId) return undefined;
  const { rows, current } = await snap();
  const now = current.find(
    (c) => c.source === "database" && c.stripePriceId === priceId && slotHasCheckout(c.planId)
  );
  if (now) return { planId: now.planId, billingCycle: now.cycle };
  const old = rows.find((r) => r.stripePriceId === priceId && slotHasCheckout(r.planId));
  if (old) return { planId: old.planId, billingCycle: old.billingCycle as BillingCycle };
  for (const planId of CHECKOUT_PLAN_IDS) {
    for (const cycle of ["monthly", "yearly"] as const) {
      if (PLAN_PRICE_MAP[planId]?.[cycle] === priceId) return { planId, billingCycle: cycle };
    }
  }
  return undefined;
}
