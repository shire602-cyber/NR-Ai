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

## C1 prospect capture, attribution, dedupe and pipeline (slice 1)

Branch `claude/growth-lead-capture` (worktree `C:/Users/arahm/muhasib-wt/growth-lead-capture`), cut from
`origin/claude/eloquent-maxwell-kjxxjc` at `6e54c238` (includes the merged C2 ledger, PR 258).
Not pushed, no PR. Nothing is sent: no email, WhatsApp or campaign; no live connector.

| Ticket              | Commit      | Test command                                                                                                                                                                                                                                                                                             | Evidence                                                                                                                                                                                                                                                               | Unresolved dependency                                                                                                                                           | Next action                                                                                                                                                                                                                                                     |
| ------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1 prospect slice 1 | see git log | `npx vitest run tests/unit/c1-growth-prospect-match.test.ts`; `npx vitest run --config tests/db/vitest.config.ts tests/db/c1-growth-prospects.test.ts tests/db/c1-growth-enquiries.test.ts tests/db/migrations.test.ts tests/db/route-matrix.test.ts tests/db/audit-au7-backup.test.ts`; `npm run check` | 22 unit; 18 + 7 DB (PGlite); 7 DB files 104 pass / 9 skipped incl. C2, migrations, route-matrix, au7-backup; full unit 100 failed / 6096 passed, all 100 also fail on base 6e54c238 (108 there); migration 0165; internal API 401/403/404; public enquiry API, no page | Native PostgreSQL not installed (PGlite only; advisory-lock serialisation not stress tested); no public page; no live ABC/FunnelLoop connector (no credentials) | Native PG + staging run; journal re-sequenced after merging C4 (0164 keeps idx 163; 0165 is idx 164, `when` = C4 + 10000; rehearsal stageReleaseSchema lists 0165 after 0164); build the form page and an ops screen; outbox confirmation behind an opt-in gate |

## C1 design notes

- System of record: a new `growth_prospects` model, NOT `firm_leads`. `firm_leads` is the NR firm
  workspace's per-user lead list (`user_id NOT NULL`, firm scoped, NRA stages
  `prospect|contacted|interested|converted|lost`, no legal-entity identity, no source attribution, no
  touches) and is excluded from tenant backups as firm-workspace data. `referrals` / `referral_codes` are
  the customer referral reward programme between users. Neither can hold NR's own commercial pipeline, so
  C1 adds its own tables and leaves both untouched (no data copied, no coupling).
- Tables (migration 0165, idempotent): `growth_prospects` (legal entity: name and normalised name,
  jurisdiction, licence id, TRN optional, language, software, size band, `original_source` immutable by DB
  trigger, partner firm/ref, owner, next action + due date, stage, loss reason, consent, suppression,
  `linked_company_id`, `merged_into_id`), `growth_prospect_contacts` (people; an email never identifies a
  prospect), `growth_prospect_touches` (UNIQUE `(source, external_id)`, payload hash, `is_primary`),
  `growth_prospect_stage_history` (append-only trigger), `growth_prospect_reviews` (dedupe queue, one row per
  ordered pair), `growth_suppressions` (append-only), `growth_sync_cursors`, `growth_sync_failures`.
  Partial unique indexes keep one live prospect per strong key (licence + jurisdiction, TRN, linked company).
- Dedupe (`prospect-match.ts`, pure and unit tested): strong = exact licence id in the same jurisdiction,
  TRN, or identical normalised name in the same known jurisdiction. A strong match auto-merges: the arriving
  touch attaches as an assist and the first-arriving touch stays primary. A strong hit whose other strong
  keys contradict (different licence or TRN), several distinct strong hits, name-only (jurisdiction missing
  or different) and fuzzy names (Jaccard or bigram similarity >= 0.8, same or unknown jurisdiction) create a
  NEW prospect plus a review item; nothing is merged silently. A reviewer can merge (the earlier prospect
  survives, so the original source is preserved; touches, contacts and consent move; the retired row stays
  as history) or keep separate (the pair does not requeue). Ingestion runs under one advisory lock, so the
  unique indexes never race.
- Stages: `new` (entry state, added so an unqualified enquiry is not "qualified"), then `qualified`,
  `demo_held`, `scoped`, `accepted`, then `payment_cleared`, `activated`, plus `lost` (loss reason required,
  also a DB check). `payment_cleared` and `activated` are derived on read from `growth_entity_events` /
  `growth_entity_activations` for the linked company (a non-production classification never derives); a
  person cannot set them and cannot move a ledger stage by hand. Linking a company only records
  `linked_company_id`: no `company_users` row, no access.
- Suppression: `isSuppressed({id, prospectId, email, phone})` (`prospect-suppression.ts`) is the single gate
  for any future dispatcher. An opt-out is an append-only row keyed by contact, prospect and normalised
  email/phone, so the same address arriving again on any channel or under another prospect is born
  suppressed. The campaign CSV export keeps only contacts with stored marketing consent that are not
  suppressed; the review export keeps everyone and flags `suppressed`.
- Sync contract (`prospect-sync.ts`): `SyncAdapter { name, map, pull? }`, `runSync` (idempotent via touches,
  cursor/checkpoint row, failed-event queue). A failed record is stored with an attempt count and
  `next_attempt_at` (60s doubling, capped at 3600s, dead after 5 attempts); `retryDueFailures` is the
  automatic retry (not scheduled yet) and `replayFailure` is one manual replay per event (a second replay is
  409, a success resolves the event, a failed replay marks it dead). Adapter implemented: CSV
  (`prospect-csv.ts`): preview (writes nothing), commit, reconciliation report, and export with the import's
  own identifiers (`source`, `external_id`), `csvCell` on every cell.
- Public form: `POST /api/public/enquiries` (CSRF token like every public POST, per-IP rate limit
  `RL_PUBLIC_ENQUIRY_MAX` / `RL_PUBLIC_ENQUIRY_WINDOW_MS`, honeypot field `website`, Turnstile when
  configured, strictBody, bilingual validation text). Marketing consent is stored only when
  `marketingConsent: true`. The visitor's `partnerRef` stays in the touch payload as a claim only (not
  trusted as attribution). The reply is a reference and never says whether the company already existed. No
  email is sent; the outbox confirmation is a TODO behind an opt-in gate.
- Copy: error codes in `serverErrors.json` and activity labels in `adminConsole.json` (en and ar) are
  appended as one contiguous block at the end of each file, for an easy merge with the parallel catalog edits.
- Backup: all eight C1 tables are in `BACKUP_EXCLUDED_TABLES` (NR platform-internal; suppressions must never
  be revived by a restore).

## Known gaps (C1)

- No public enquiry page, no ops screen, no live connectors (ABC CRM, FunnelLoop): only the contract, the
  CSV adapter and the failed-event queue exist. `retryDueFailures` runs as the scheduled job `growth.prospectSyncRetry` (every 5 minutes, batch cap 50, overlap-guarded).
- "First-arriving touch is primary" means first processed, not earliest `received_at`: a back-dated CSV
  import of old ABC data arriving after a live form touch becomes the assist.
- Fuzzy matching loads up to 400 candidates sharing a name token; fine for thousands of prospects, not for a
  large CRM load. Arabic fuzzy matching relies on letter folding only (no transliteration between scripts).
- Re-opting in (lifting a suppression) is intentionally not implemented; an unsubscribe link/endpoint and the
  confirmation email through the outbox are slice 2.
- Merge never un-merges. A retired prospect keeps its own stage history on its row (the survivor's detail view
  includes it).
- Derived stages are computed when a prospect list, drilldown or detail is read (and on link and merge), not by
  a job, so the history timestamp is the first read after the ledger event.
- Only an NR platform admin can use the internal endpoints; there is no finer NR sales role yet.
- The journal entry for 0165 uses idx 163 and the next 10,000 ms `when` after 0162; if 0163/0164 land first,
  re-sequence idx and `when` (the migrations test enforces idx = position and a fixed cadence).

## C3 acquisition workflows the team can run (slice 1: accountable tasks)

Branch `claude/growth-acquisition-tasks` (worktree `C:/Users/arahm/muhasib-wt/growth-acquisition-tasks`), cut from the
local, unpushed `claude/growth-lead-capture` (C1) at `a36ce313`. Not pushed, no PR. Nothing is sent: no email,
WhatsApp or SMS is enqueued anywhere in this slice.

| Ticket                    | Commit      | Test command                                                                                                                                                                                                                                          | Evidence                                                                                                                                                                                           | Unresolved dependency                                                                   | Next action                                                                                   |
| ------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| C3 growth tasks (slice 1) | see git log | `npx vitest run tests/unit/c3-growth-task-planner.test.ts tests/unit/c3-growth-task-dispatch.test.ts`; `npx vitest run --config tests/db/vitest.config.ts tests/db/c3-growth-tasks.test.ts tests/db/migrations.test.ts tests/db/route-matrix.test.ts` | counts are in the slice report; migration 0166 (journal idx 165 after 0165_c1; branch merged with the post-C1 integration head 8e2f187c, schema/rehearsal/backup lists keep C4, C1 and C3 entries) | Native PostgreSQL not installed (PGlite only); no staging run; job not enabled anywhere | Staging run with `GROWTH_TASKS_JOB_ENABLED=true`; task queue screen; channel flows (slice 2+) |

## C3 design notes

- Tables (migration 0166, idempotent): `growth_tasks` (UNIQUE `business_key`, kind CHECK, company and/or
  prospect subject, owner, `due_at`, status, `attempts`/`next_attempt_at`/`last_error`, completion fields) and
  `growth_task_events` (append-only trigger; created, assigned, started, completed, cancelled, auto_closed,
  dispatch_blocked, dispatched (reserved for the sending slice), retry_scheduled, dead; actor user or system).
  Both are in `BACKUP_EXCLUDED_TABLES`. `dead` was added to the status list for the retry strategy.
- Keys: `lifecycle:<kind>:<companyId>` and `prospect:followup_1bd:<ingestedProspectId>:<touchId>` (the
  ingested prospect id never changes on merge, so a merge cannot duplicate a task).
- Pure planner `server/services/growth/task-planner.ts`; Dubai maths in `dubai-time.ts` (fixed UTC+4; UAE
  weekend Saturday and Sunday; public holidays NOT modelled). The runner `task-generator.ts` reads the C2
  ledger (production companies only: a non-production classification plans nothing and cancels open tasks).
- Anchors: `setup_24h` and `migration_escalation_d7` hang on the earliest live `payment_cleared` (+24h, +7d)
  and apply while there is no `first_eligible_action`; when the action already exists at the checkpoint a
  `skipped_not_applicable` row is recorded instead of an open task. `support_check_d14`,
  `close_referral_d30`, `renewal_review_d45` hang on the activation (the later of payment and first action)
  at +14/+30/+45 days and apply only while the company is active. `followup_1bd` hangs on the referral touch
  `received_at` (+1 UAE business day) for sources abc_crm, nr_referral, practice_referral.
- Tasks are created only once their checkpoint has arrived and only within 90 days of it (no backfill flood
  for old customers). Auto-close (condition resolved) sets `skipped_not_applicable` with an `auto_closed`
  event; a reversal, refund, loss or non-production reclassification sets `cancelled` with a `cancelled`
  event. A task a person already completed or cancelled is never touched.
- Owner defaults to the owner of the prospect linked via `growth_prospects.linked_company_id` (or the
  referral prospect's owner); otherwise the unassigned queue. Starting an unowned task claims it.
- Retry (generator, not sending): per-subject failure isolation; live tasks of a failing subject get
  `attempts + 1`, `last_error`, `next_attempt_at` (5m doubling, 6h cap) and a `retry_scheduled` event; at 5
  attempts the task goes `dead` (staff complete or cancel it). A failure before any task exists is logged and
  retried on the next run. The job is registered as `growth.taskGenerator` (every 15 minutes) ONLY when
  `GROWTH_TASKS_JOB_ENABLED=true` (default off). `POST /api/internal/growth/tasks/run` runs it on demand.
- Dispatch gate `task-dispatch.ts` (`canDispatch`, `attemptDispatch`): (1) `SENDING_NOT_AUTHORIZED` unless the
  channel is in `GROWTH_SENDING_AUTHORIZED_CHANNELS` (default empty; no per-channel operator or connector
  "sending authorized" flag exists in the codebase, and provider API keys mean capable, not authorized);
  (2) `QUIET_HOURS` in Dubai time, default 21:00-08:00 plus all of Saturday and Sunday
  (`GROWTH_QUIET_HOURS`, `GROWTH_QUIET_WEEKENDS`); (3) `DUPLICATE_DISPATCH` per task and channel from a
  `dispatched` event; (4) `RECIPIENT_SUPPRESSED` via C1 `isSuppressed`; (5) `DAILY_CAP_REACHED` via `GROWTH_DAILY_SEND_CAP` (default 0, per Dubai day, global
  across the platform and all channels, checked last; the cap is soft (check-then-act), so the future sending
  slice must serialize the count with the `dispatched` insert). Blocked attempts write
  `dispatch_blocked`. Nothing is enqueued.
- Admin API `/api/internal/growth/tasks` (auth + admin): list (owner, kind, status, due=today|overdue),
  detail with events, assign, start, complete (outcome and note required), cancel (reason required), run.
  Audit actions `growth.task_assign|start|complete|cancel|run`, entity `growth_task`.
- The 0166 journal entry uses idx 164 and the next 10,000 ms `when` after C1's 0165 (idx 163). C1's idx 163
  collides with C4's 0164 on another branch; re-sequence all of them together. `scripts/rehearsal/run.mjs`
  stages 0165 and 0166 in `stageReleaseSchema()`.

## C3 known gaps

- Operator outbound limits: none exist in the codebase (searched server/ and shared/); the gate has no
  rate cap. Needs an operator-set daily/hourly cap and connector budget before any sender is built.
- "Logged contact" does not exist in C1 (no contact log). A follow-up auto-closes when the prospect leaves
  stage `new`, opts out or is merged; otherwise staff complete it with an outcome.
- Out of scope this slice: firm pilot and batch tracker, FunnelLoop sync/campaign membership, demo and
  clinic booking, inbound setup sessions, any UI (queue screen), and actually sending anything.
- Public holidays are not modelled in business-day maths.
- No cross-instance lock on the runner (only in-process overlap protection plus the job registry); the
  UNIQUE business key keeps a double run harmless.
- Task-queue UI, SLA breach alerts and escalation to a manager are not built.
