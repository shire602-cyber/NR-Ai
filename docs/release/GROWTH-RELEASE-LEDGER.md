# Muhasib year-one growth build: release ledger

Branch `claude/growth-activation-ledger`, base `8ece2dab` (`claude/gracious-bohr-pymgxi`).
Nothing here is pushed, merged, deployed or verified against staging, Stripe sandbox or A-Cube.

| Ticket | Commit | Test command | Evidence | Unresolved dependency | Next action |
| --- | --- | --- | --- | --- | --- |
| C2 activation ledger (slice 1) | 19187175 | `npx vitest run tests/unit/c2-growth-activation-reducer.test.ts`; `npx vitest run --config tests/db/vitest.config.ts tests/db/c2-growth-activation-ledger.test.ts tests/db/migrations.test.ts`; `npm run check` | 6/6 unit; 16 pass, 4 skipped (PGlite concurrency skips) DB; check + guards green; route registration 97 modules | Native PostgreSQL not installed (PGlite only); staging run not done; Stripe test-mode webhook not exercised | Run on native PG + staging; hook bill posting and bank reconciliation as first actions; add refund/reversal events |
| A1 / B1 / B2 billing + practice | none | none | none | Prior package work (`shared/billing-plans.ts`, practice routes, practice-queue, 3 named tests, build doc) is on another machine | Pull it here, reconcile, then apply owner's prices (Free/49/129/299; annual 0/468/1,188/2,988) |

## C2 design notes

- `growth_entity_events`: append-only (UPDATE trigger), UNIQUE `idempotency_key`.
  Keys: `payment_cleared:stripe:<invoice.id>`, `first_action:<companyId>`.
- `growth_entity_activations`: UNIQUE `company_id`; both evidence ids; `activated_at` = later of
  the two earliest events; cohort `adoption` when the company is in `growth_baseline_entities`.
- Producers: Stripe `invoice.paid` with amount > 0 (after `recordPaidSubscriptionInvoice`);
  `issueInvoice` after commit (not credit notes, not already-issued). Both use the never-throw wrapper.
- Read: `GET /api/internal/growth/activations?month=YYYY-MM`, platform admin only (`adminMiddleware`).
  `GROWTH_UNAVAILABLE_SOURCES` returns `state: "unavailable"` instead of 0.

## Known gaps (C2)

- Companies have no sandbox/demo/imported flag, so staff demo companies that issue an invoice and
  pay can count. Needs a company classification before counts are trusted.
- `environment` comes from `NODE_ENV`; staging likely reports `production`. Counts are per database.
- Cash-sale issue, bill posting and bank reconciliation do not emit first actions yet.
- Offline NR payments and Practice agreements covering named entities have no producer yet.
- `BASELINE_CUTOFF` (30 Nov 2026 23:59:59 Dubai) is a constant; baseline freeze is a manual call.

## Pre-existing failures (also on base 8ece2dab)

- `tests/unit/schema-storage-split.test.ts` barrel test: CRLF in working copy of `shared/schema.ts`.
- `tests/db/b1-posting-guards.test.ts` NH1, NH2, M3, NH3: HTTP 500 under PGlite/Windows; not triaged.
- `tests/unit/public-launch-surface.test.ts`: 1 of 67 fails on the shared checkout; not triaged.
