# Muhasib year-one growth build: release ledger

Branch `claude/growth-activation-ledger`, base `8ece2dab` (`claude/gracious-bohr-pymgxi`).
Nothing here is pushed, merged, deployed or verified against staging, Stripe sandbox or A-Cube.

| Ticket                                     | Commit                                                                                                                                 | Test command                                                                                                                                                                                                                                                                        | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Unresolved dependency                                                                                                                                               | Next action                                                                                                               |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| C2 activation ledger (slice 1)             | 19187175                                                                                                                               | `npx vitest run tests/unit/c2-growth-activation-reducer.test.ts`; `npx vitest run --config tests/db/vitest.config.ts tests/db/c2-growth-activation-ledger.test.ts tests/db/migrations.test.ts`; `npm run check`                                                                     | 6/6 unit; 16 pass, 4 skipped (PGlite concurrency skips) DB; check + guards green; route registration 97 modules                                                                                                                                                                                                                                                                                                                                                            | Native PostgreSQL not installed (PGlite only); staging run not done; Stripe test-mode webhook not exercised                                                         | Run on native PG + staging; hook bill posting and bank reconciliation as first actions; add refund/reversal events        |
| C2 activation ledger (slice 2: trust gaps) | 9b3cc676                                                                                                                               | `npx vitest run tests/unit/c2-growth-activation-timeline.test.ts`; `npx vitest run --config tests/db/vitest.config.ts tests/db/c2-growth-lifecycle.test.ts tests/db/c2-growth-activation-ledger.test.ts tests/db/migrations.test.ts tests/db/route-matrix.test.ts`; `npm run check` | classification, cash-sale/bill/bank first actions, offline NR + practice-agreement payments, refund/loss/reactivation/correction, monthly roll-forward (counts in the slice report)                                                                                                                                                                                                                                                                                        | Bill-approve route wiring not exercised on PGlite (approve needs a second pooled connection); native PostgreSQL, staging and Stripe test-mode refund/cancel not run | Run on native PG + staging; decide Practice agreement model (no agreement table exists); wire an NR payer-side ops screen |
| C4 founder growth dashboard (slice 1, API) | `feat(growth): C4 founder growth dashboard API` (52b349bb) plus the forward-merge and copy commit on `claude/growth-founder-dashboard` | `npx vitest run tests/unit/c4-growth-founder-plan.test.ts`; `npx vitest run --config tests/db/vitest.config.ts tests/db/c4-growth-founder-dashboard.test.ts tests/db/c2-growth-lifecycle.test.ts tests/db/migrations.test.ts tests/db/route-matrix.test.ts`; `npm run check`        | plan vs actual per month, channel attribution, drilldown, CSV, snapshots + drift, bank-rec first-action short-circuit (evidence: c4 unit + s5-backup 17 passed; DB gate c4, c2-ledger, c2-lifecycle, migrations, route-matrix, au7-backup 88 passed / 9 skipped on PGlite; c4 DB file 9 passed; `npm run check` and `check:migrations` green; en/ar serverErrors for 5 C4 codes and adminConsole labels for 4 actions / 2 entities; 5 C4 tables in BACKUP_EXCLUDED_TABLES) | Stacked on PR 258 (not merged); native PostgreSQL and staging not run; no client UI                                                                                 | Review and merge PR 258 first; set entity channels for real customers; load the seed and a revised forecast               |
| A1 / B1 / B2 billing + practice            | none                                                                                                                                   | none                                                                                                                                                                                                                                                                                | none                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Prior package work (`shared/billing-plans.ts`, practice routes, practice-queue, 3 named tests, build doc) is on another machine                                     | Pull it here, reconcile, then apply owner's prices (Free/49/129/299; annual 0/468/1,188/2,988)                            |

## C2 design notes

- `growth_entity_events`: append-only (UPDATE trigger), UNIQUE `idempotency_key`.
  Keys: `payment_cleared:stripe:<invoice.id>`, `first_action:<companyId>`.
- `growth_entity_activations`: UNIQUE `company_id`; both evidence ids; `activated_at` = later of
  the two earliest events; cohort `adoption` when the company is in `growth_baseline_entities`.
- Producers: Stripe `invoice.paid` with amount > 0 (after `recordPaidSubscriptionInvoice`);
  `issueInvoice` after commit (not credit notes, not already-issued). Both use the never-throw wrapper.
- Read: `GET /api/internal/growth/activations?month=YYYY-MM`, platform admin only (`adminMiddleware`).
  `GROWTH_UNAVAILABLE_SOURCES` returns `state: "unavailable"` instead of 0.

## C2 slice 2 design notes

- Classification: `growth_company_classifications` (migration 0162), keyed by company id, absent row =
  `production`; values `staff_demo | sandbox | internal_test` never activate or count. Who/when/previous value
  are on the row and in `audit_logs` (`growth.company_classification`). Admin POST/GET
  `/api/internal/growth/companies/:companyId/classification`. Reclassifying after activation sets the
  activation row to `status = excluded` (events untouched); counts, drilldown and the roll-forward drop it
  from every month, because a demo company was never a real activation. Setting `production` again
  re-derives it from the retained evidence.
- The repo has no demo/sandbox company concept to auto-classify (searched schema, seeds, QA fixtures,
  docs/dev-commands.md; `companies.company_type` is the access model client|customer, not a demo flag).
  The staging demo companies (for example "Demo Trading LLC") must be classified by an admin call.
- First-action producers, all keyed `first_action:<companyId>` and recorded after commit via
  `recordFirstActionSafe`: `issueInvoice` (invoice_issued), cash-sale route (cash_sale_issued),
  bill approve route via `recordBillPostedFirstAction` (bill_posted; origin `import` skipped),
  `applyMatch` and `confirmPendingEntry` (bank_reconciled; matches that only settle opening-balance
  journals/invoices or imported bills are skipped).
- Payments: Stripe `invoice.paid` (amount stored), admin `POST /api/internal/growth/payments/offline`
  (key `payment_cleared:offline_nr:<reference>`, integer fils, a reused reference for another
  company/amount is 409), admin `POST /api/internal/growth/practice-agreements/payments` (key
  `payment_cleared:practice:<agreementReference>:<companyId>`, one event per named company, optional
  firm must be linked by an active client link or engagement). There is NO paid-agreement table:
  `engagements` is a firm's own service contract with its client, not an NR invoice, so agreements are
  identified by an admin-supplied reference. A firm's own subscription never activates clients: payment
  events exist only for the named company ids.
- Lifecycle (pure reducer `reduceEntityTimeline`): `payment_refunded` (Stripe `charge.refunded` with
  `refunded = true`, matched to the payment by Stripe invoice id; partial refunds ignored),
  `entity_lost` (Stripe subscription deleted that downgraded the company to free),
  `entity_reactivated` (derived marker written when a payment arrives after a loss or reversal), and
  admin `correction` (reason required). A full refund of the last live payment, or a correction, reverses
  the activation as a `corrections` movement in the refund month; the activation month is not rewritten.
  The first activation is the only `new`; every later return is `reactivated`.
- GET `/api/internal/growth/activations?month=` keeps `counts` and `activations` and adds
  `rollForward` per cohort and total: opening + newActivations + reactivated - lost - corrections = closing,
  Dubai month boundaries, derived from the ledger for production companies. Opening counts ledger
  activations only (customers paying before the ledger started are not in it).

## Known gaps (C2)

- Staging/production demo companies are not auto-classified; an admin must POST the classification.
- `environment` comes from `NODE_ENV`; staging likely reports `production`. Counts are per database.
- First-action producers not hooked: debit-note issue and the firm VAT-workpaper invoice posting (both
  call `issueInvoiceInTx` for firm-driven documents), receipts, payroll, journals.
- Stripe `charge.refunded` needs the charge's `invoice` (present on API 2024-12-18; removed in newer
  API versions, then the refund is logged and skipped). Refunds of offline and practice payments, and
  partial refunds, are not modelled; use an admin correction.
- `entity_lost` is emitted only from the Stripe subscription-deleted handler. Past-due, paused, offline
  non-renewal and firm-agreement expiry do not produce a loss.
- No ops UI for the admin endpoints; they are API only.
- `BASELINE_CUTOFF` (30 Nov 2026 23:59:59 Dubai) is a constant; baseline freeze is a manual call.
- The bill-approve route hook is covered at the seam (`recordBillPostedFirstAction`) here; the route test
  only runs on native Postgres (PGlite cannot run bill approval, pre-existing).

## C4 founder dashboard design notes (slice 1, API only)

- Migration `0164_c4_growth_founder_dashboard` (journal idx 163; the number 0163 is left free for PR 203).
  Tables: `growth_plan_versions`, `growth_plan_targets`, `growth_plan_capacity`, `growth_entity_channels`,
  `growth_month_snapshots`. DB triggers reject UPDATE/DELETE on the four plan/snapshot tables.
- Plan inputs are immutable versions per label (`original_budget`, `revised_forecast`); a revision is a new
  version row set and the reader uses the latest version of the requested label. The original budget is
  frozen at version 1 (a second `original_budget` is a 409): changes are recorded as `revised_forecast`.
  The seed (`ORIGINAL_BUDGET_SEED`, a pure constant) is loaded only by the admin call
  `POST /api/internal/growth/plan-versions/seed-original-budget` (idempotent; never auto-run in a migration).
  The 70-entity opening universe is not stored or counted anywhere.
- The seed gives a loss budget per month, not per channel, so it is stored on a `channel = 'all'` row
  (gross 0); the four channel rows carry the gross targets. Cumulative net is derived, not stored.
- Actuals: new = `growth_entity_activations` (cohort `new`, not excluded), the same source as the C2 count;
  reactivated / lost / corrections come from the event-ledger timelines (production companies only).
  Channel = `growth_entity_channels` (admin POST `/companies/:id/channel`); no mapping = `unattributed`,
  never guessed. Cohort `adoption` (NR legacy) is reported as its own metric and its lifecycle movements as
  `adoption.movements`; it is never in acquisition gross or net.
- Net = new + reactivated - lost - corrections (acquisition cohort). Cumulative runs from Dec 2026 (or an
  earlier `from`). Variance = actual minus plan (gross new, net, cumulative net).
- Source flag: `GROWTH_UNAVAILABLE_SOURCES` set => every actual for the range is `{state:"unavailable"}`
  (cumulative actuals stay unavailable from the first unavailable month on). A month with no activity is
  `state ok`, value 0. Every metric has `definition`, `window` (Dubai month bounds as UTC instants) and
  `lastSourceSync` (latest received_at of the contributing events, null when none).
- Capacity: required hours = gross activations x 2 h x 1.3 (computed as n x 26 / 10, so 94 gives 244.4) for
  plan and actual; `availableStaffHours` is an optional per-month plan input on a plan version and
  `capacityShortfall` is true/false once it is provided, null while it is not.
- Endpoints (platform admin only): `GET /founder`, `GET /founder.csv`, `GET /founder/drilldown`,
  `GET|POST /founder/snapshots`, `GET|POST /plan-versions`, `POST /plan-versions/seed-original-budget`,
  `GET|POST /companies/:companyId/channel`. CSV uses `shared/csv.ts csvCell` (S05 formula guard).
- Snapshots are append-only revisions per month (`UNIQUE(month, revision)`). The founder read returns the
  latest revision per month and `driftFromSnapshot` (actual fields whose live value differs from the frozen
  row); a plan revision is a new version, not drift.
- Perf follow-up: `growthFirstReconciliation` (bank-reconciliation.service.ts) now returns after one indexed
  lookup of `first_action:<companyId>` when the event exists, so later reconciliations run no
  opening-balance target queries. It was the only first-action producer with pre-queries (invoice, cash sale
  and bill hooks only call `recordFirstActionSafe`). Trade-off: a repeat reconciliation no longer re-attempts
  the activation sync that `recordGrowthEvent` runs on replays; the payment producers still run it.

## Known gaps (C4)

- No client UI; no price or AED amounts by design.
- Channel attribution is manual (admin POST); no import and no automatic derivation from firm links or
  referral sources. Existing activations stay `unattributed` until mapped.
- A single `GROWTH_UNAVAILABLE_SOURCES` flag makes all actuals unavailable (the existing mechanism is not
  per source). Adoption-cohort movements are summarised, not drillable.
- `growth_plan_targets.channel` allows `all` (loss budget not split by channel), an addition to the four
  channels in the brief.
- Not run: native PostgreSQL, staging, any external call.

## Pre-existing failures (also on base 8ece2dab)

- `tests/unit/schema-storage-split.test.ts` barrel test: CRLF in working copy of `shared/schema.ts`.
- `tests/db/b1-posting-guards.test.ts` NH1, NH2, M3, NH3: HTTP 500 under PGlite/Windows; not triaged.
- `tests/db/purchases-bills.test.ts` + `banking-reconciliation.test.ts`: 18 failed / 70 passed / 1 skipped
  on both base 8ece2dab and 9b3cc676 (bill approve 500: needs a second pooled connection, PGlite has one).
- `tests/unit/public-launch-surface.test.ts`: 1 of 67 fails on the shared checkout; not triaged.
