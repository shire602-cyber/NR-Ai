/*
 * DEFAULT plan prices (AED, excluding VAT): used only when `plan_prices` has no row for a plan and
 * cycle (a fresh database, or before the owner records a price in the admin Pricing panel).
 * Server code (server/services/billing/plan-prices.ts) and tests import this file; client code
 * must never import it (tests/unit/a1-plan-prices-no-literals.test.ts), so no price figure ships
 * in a browser bundle. Owner-approved 2026-11-28: 55 / 95 / 165 monthly, 680 / 950 / 1,950
 * yearly (Starter yearly changed to 660 = 12 x 55 by the owner 2026-12-09); E-invoicing 990 a year; Managed "from" 499 a month. Yearly is stored explicitly, never
 * derived from the monthly price. Practice has no figure (quote).
 */
import type { PriceBook } from "./plan-prices";

// prettier-ignore
export const DEFAULT_PLAN_PRICES_AED: PriceBook = {
  starter: { monthly: 55, yearly: 660 },
  professional: { monthly: 95, yearly: 950 },
  enterprise: { monthly: 165, yearly: 1950 },
  managedFromMonthly: 499,
  einvoiceYearly: 990,
};

export function defaultPriceBook(): PriceBook {
  return JSON.parse(JSON.stringify(DEFAULT_PLAN_PRICES_AED)) as PriceBook;
}
