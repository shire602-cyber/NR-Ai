# Plan pricing (A1)

Owner decision (reverses the earlier STEP3 rule "plan prices live only in `shared/plans.ts`"):
platform admins change plan prices in the admin console, and the change applies on every page and
at checkout, with a history of who changed what.

## Rule

Plan prices are set in the admin Pricing panel (`plan_prices` table, append-only, audited).
`shared/plan-price-defaults.ts` holds the defaults only. Read prices only via
`server/services/billing/plan-prices.ts`.

## Data

`plan_prices` (migration `0168_a1_plan_prices`, renumbered before it is pushed): one row per price
change. Columns: plan id, billing cycle, `amount_fils` (integer fils, AED, excluding VAT), Stripe
price id, whether it was verified against Stripe, `effective_from`, who (`created_by`,
`created_by_email`), a required `reason`, `created_at`. A trigger rejects UPDATE and DELETE. The
current price of a plan and cycle is the latest row with `effective_from <= now` (ties: the later
`created_at`); a future-dated row takes effect at its date. It is platform data (no `company_id`),
so it is not part of company backups.

Slots: Starter, Professional, Enterprise (monthly and yearly), E-invoicing (yearly), Managed
(monthly, a display "from" price with no Stripe price). Practice is a quote and has no number.

Defaults (no row yet): Starter 55 / 680, Professional 95 / 950, Enterprise 165 / 1,950,
E-invoicing 990 a year, Managed from 499 a month, all AED excluding VAT. The Stripe price id of a
slot with no row comes from `STRIPE_PRICE_<PLAN>_<CYCLE>`.

## One reader

- Server: `server/services/billing/plan-prices.ts` (cached 60 seconds, dropped on every change; a
  future-dated row shortens the cache so it takes effect at its date). Express refreshes the shared
  price book (`shared/plan-prices.ts`) on every request, so `planPrice()`, the public catalog, the
  subscription page, emails and the server-rendered marketing metadata all see the same prices.
  Other app instances catch up within 60 seconds.
- Browser: no price figure in any bundle. `main.tsx` loads `GET /api/billing/plans` before the first
  render (`client/src/lib/priceBook.ts`); `shared/plans.ts` and the marketing helpers read the book.
- Checkout and plan changes (`stripe.service.ts`) bill the current slot's Stripe price id and refuse
  a plan and cycle with none (`PLAN_PRICE_NO_STRIPE_ID`).
- Webhooks and reconcile map a Stripe price id to a plan and cycle from the current ids, every
  historical id in `plan_prices`, and the environment defaults.

## Existing subscribers

Not migrated. A subscription stays on the Stripe price it subscribed to. A new price reaches it only
when its plan or cycle is changed through checkout or the portal, which bill the then-current price.
Old Stripe price ids stay in the history so webhooks keep mapping those subscriptions.

## Admin panel

Admin console > Pricing (`/admin/pricing`, platform admins only; API `GET /api/admin/pricing`,
`GET /api/admin/pricing/history`, `POST /api/admin/pricing` behind `adminMiddleware`). Admins create
the Stripe price in Stripe first (this code never creates Stripe objects) and paste its id. With a
Stripe key configured the id is fetched and its amount, currency (AED) and interval must match, else
the change is refused; with no key it is stored as "not verified". Each change is one append-only row
plus one `billing.plan_price_set` audit row (actor, old and new, reason) in the same transaction.
