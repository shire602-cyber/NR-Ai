# Team board

The chief of staff (`/chief`, running as `/loop /chief`) is the only writer of this file, except
`## Settings`, `## Owner goals` and answers under `## Needs owner`, which the owner edits. Work that
needs the owner waits; everything else keeps moving.

## Settings

- paused: no
- max_agents: 10
- merge: after-review <!-- after-review = chief merges PRs into the integration branch after PM review (+ Fable for high-risk) and green CI, and releases to main at most every 12h on green CI; off = PRs only -->
- fable_review: high-risk <!-- high-risk = Fable 5.2 on ledger/tax/money/migration/tenancy/RBAC/auth; off = no Fable -->
- base_branch: claude/eloquent-maxwell-kjxxjc <!-- integration branch; release PRs take it to main, and main deploys -->
- goal: launch - fix launch blockers first (P0), then P1, then polish

## Departments

| Department | PM             | Covers                                                                     |
| ---------- | -------------- | -------------------------------------------------------------------------- |
| ledger     | `pm-ledger`    | ledger, invoices/bills, payments, bank rec, FX, assets, inventory, payroll |
| tax        | `pm-tax`       | VAT 201, corporate tax, compliance calendar, e-invoicing                   |
| reporting  | `pm-reporting` | statements, dashboards, report render/delivery, Reports page               |
| firm       | `pm-firm`      | firm product, document chasing, WhatsApp, client portal, growth            |
| ai         | `pm-ai`        | AI GL, OCR/receipts, email intake, anomalies, auto-reconcile               |
| frontend   | `pm-frontend`  | app shell, i18n/RTL, a11y, public site, bundle                             |
| platform   | `pm-platform`  | auth, RBAC, tenancy, schema/migrations, billing, CI, deploy, security      |

## Owner goals

<!-- Owner: add goals here in plain words; the chief hands them to the right PM. -->

## Needs owner

<!-- Questions only the owner can answer. The ticket waits; nothing else does. Answer under each question. -->

- N-01 (platform, P0 action): turn on branch protection for `main` with the required CI checks. Every merge to main deploys, and nothing stops a red merge today.
- N-02 (platform): pick an error-tracking provider (e.g. Sentry). `server/services/monitoring.ts` is a stub, so production errors raise no alert at launch.
- N-03 (platform): redeploy staging to current main (staging runs 8e2f187c) and give staging smoke credentials, so T-039 (production smoke) and T-022 (S04 e-invoice gating) can run.
- N-04 (tax, P0): get A-Cube and Complyance sandbox credentials and run the first live dry run (docs/release/asp-sandbox-runbook.md). Without it, e-invoicing cannot be called launch-ready.
- N-05 (tax, P0): buyers without a TRN (foreign, B2C): which Peppol scheme/ID should we send, or should they be excluded from e-invoicing? Blocks the scheme part of T-021.
- N-06 (ai): which OCR provider and AI key will be live at launch, and can a sandbox account run a real receipt end to end (register O02)?
- N-07 (ai): should the AI GL queue ever auto-post to the ledger without a human approving it at launch?
- N-08 (firm): is AED 50 credit to the referrer and 20% off for the referee the launch referral offer? (hard-coded in referrals.routes.ts)
- N-09 (frontend/firm): launch-copy flags in client/src/components/marketing/phase/home/flags.ts stay off until you confirm each: SHOW_DATA_RESIDENCY, SHOW_WHATSAPP (needs a real number; recommended off, WhatsApp is firm-only), FREE_MIGRATION_HELP, PROVIDER_FEES_CONFIRMED_ZERO; and the illustrative savings assumptions in home/savings.ts.
- N-10 (firm): practice agreements are an admin-supplied reference with no table. Is that acceptable at launch?
- N-11 (platform): bcrypt cost (10, hard-coded at 7 call sites) and CSRF returning 401 vs 403 without credentials: keep as they are?

## Running

<!-- agent id | kind | department | ticket | started -->

- a95e6856 | builder | reporting | T-002 | 2026-11-29
- a9ba57dc | builder | ledger | T-006 (#279) | 2026-11-29
- a1d02fd7 | builder | frontend | T-014 | 2026-11-29
- ab9557c7 | builder | reporting | T-001 (retry 1) | 2026-11-29
- a9667f0e | builder | platform | T-018 | 2026-11-29
- ac428e96 | reviewer | tax | PR #284 | 2026-11-29
- a1b41809 | builder | firm | T-030 | 2026-11-29
- a53d9fbd | builder | firm | T-028 | 2026-11-29
- a14ae712 | builder | tax | T-020 | 2026-11-29
- af46d9bd | builder | tax | T-019 (#286) | 2026-11-29

## Backlog

<!-- id | status | priority | title | files | depends_on | branch | PR. Briefs come from the PM reports; the chief writes the full builder brief at dispatch. -->

### ledger

- T-006 | in_progress | P1 | Bring #279 credit-note shared-tier fix up to the integration branch | invoice-posting.service.ts, tests/db/credit-note-shared-tier.test.ts | - | loop2/credit-note-shared-tier-supply-type | #279 | high-risk
- T-007 | ready | P1 | Merge integration into #203 and renumber its quantity migration to the next free number on the integration branch | migrations/, shared/schema/purchasing.ts, shared/validators/bills.ts, tests/db/bill-line-quantity.test.ts | - | sol/widen-bill-line-quantity | #203 | migration, high-risk
- T-008 to T-013 | done: already fixed by commit fbcb9e3c (VAT settlement in a foreign-currency ledger, A/R reversal netting, tax-point date, idempotent year-end close, partial exemption, bad-debt cap)
- note: needs a fresh audit under the verify-first rule. Unverified: #83 findings 11-16 (aging dates for write-off reinstatement and payment void, GL closing balance over 25k rows vs trial balance, foreign credit-refund FX leg, Box 9/10 split); from the closed launch PRs: posting-vs-filing race, invoice numbering after imports, backdated-journal confirm, zero-salary payroll, VAT dates a day late on VATFiling.tsx, credit card as a liability account.

### tax

- T-019 | in_progress | P1 | Finish #286: share the bad-debt recovery test with the relief list | vat-engine.ts, vat-adjustments.service.ts, tests/db | - | codex/vat201-bad-debt | #286 | high-risk
- T-020 | in_progress | P0 | Re-run PINT AE and ASP mock dry run after the rounding change | einvoice tests, asp-sandbox-runbook.md | - | agent/T-020-pint-ae-rounding-check
- T-021 | ready (verify step now; scheme part waits on N-05) | P0 | Readiness warning for buyers without a TRN before e-invoice submit | einvoice/readiness.ts, einvoice.service.ts, en/ar einvoicing catalogs, tests/unit
- T-022 | blocked on N-03 | P1 | Verify S04 appointment gating on staging | RELEASE-REGISTER S04 row
- PR #284 | fable_review | - | Compliance calendar keeps user-acted rows (merge-ready per PM)
- note for next audit: filing evidence, stale VAT return at submit, VAT return part-payments, FAF one-year cap (from the closed launch PRs).

### reporting

- T-001 | in_progress (retry 1) | P1 | Notice when the Reports Ledger tab is built from the capped /journal (1000 entries) | reports hooks, LedgerTab, KPIs, en/ar, tests/unit | - | agent/T-001-gl-truncation-notice
- T-002 | in_progress | P1 | DB test for scheduled report delivery end to end | tests/db/report-delivery-outbox.test.ts | - | agent/T-002-report-delivery-e2e-test
- T-003 | ready | P2 | Period, basis and export shell for A/P aging | reportCatalog.ts, A/P aging view, report header, en/ar | -
- T-004 | ready | P2 | Report shell for FX exposure and Cost Center P&L | reportCatalog.ts, report header, en/ar | T-003
- T-005 | ready | P2 | Basis captions for snapshot and proxy reports | reportCatalog.ts, reports tabs, ar-catalog overlay | -
- rejected: "Verify Reporting launch gates" (main CI already runs them, all green).
- note for next audit: proforma PDF, CSV links on report screens, customer credit balances on A/R ageing.

### firm

- T-028 | in_progress | P0 | Capture referral code at signup and record the referral | signup handler, referrals routes/storage, register page, tests/db | -
- T-029 | ready | P0 | Harden referral track-signup (crypto codes, idempotent per code+email, rate limit) | referrals.routes.ts, storage/engagement.ts, tests/db | T-028
- T-030 | in_progress | P0 | Public enquiry form on the marketing site | marketing Forms/EnquiryForm, en/ar marketing catalogs, tests/unit | -
- T-031 | ready | P1 | NR admin prospects and tasks screen over /api/internal/growth | client/src/pages/admin, adminConsole en/ar, tests/unit | T-030
- T-032 | ready | P1 | Founder growth dashboard over the C4 API | client/src/pages/admin, adminConsole en/ar, tests/unit | T-031
- T-033 | ready | P1 | Register the prospect retry job with a batch cap and overlap guard | growth/prospect-sync.ts, job registry, tests/db | -
- T-034 | ready | P1 | Operator send cap (default 0) on the growth dispatch gate | growth/task-dispatch.ts, validators, tests/unit | -
- T-035 | ready | P2 | Auto-classify demo companies; emit entity_lost on loss paths | growth/activation-ledger.ts, activation-timeline.ts, tests/db | - | high-risk (money)

### ai

- T-023 | ready | P1 | Finish #264: flag Net Total receipts that have a Change line (one-function fix + 4 corpus rows) | receipt-tender.ts or receipt-ocr-parser.ts, corpus.json, tests/unit | - | loop2/receipt-net-total-corpus | #264
- T-024 | ready | P2 | Flag tender above Net Total on zero-VAT receipts; guard the 21 x VAT split-tender rule | receipt-tender.ts, receipt-ocr-parser.ts, corpus.json | T-023
- T-025 | ready | P1 | Extend the AI degradation test to every AI route (no 500 without a key) | tests/integration/ai-degradation.test.mjs | -
- T-026 | ready | P1 | DB test for autonomous GL posting guard rails (confidence, period lock, tenancy, idempotent) | tests/db/ai-gl-posting-guards.test.ts | - | high-risk
- T-027 | ready | P2 | aiLimiter and strictBody on the remaining AI routes | ai.routes.ts, ai/bodies.ts, ai/forecast-classifier.ts, ai/assistant.ts, route-module-split test | -

### frontend

- T-014 | in_progress | P0 | Run the Arabic runtime and public crawls in CI | ci.yml, docs/testing-runtime.md, locale catalogs | -
- T-015 | ready | P1 | npm scripts and CI steps for the axe a11y crawl (+ fixes) | package.json, ci.yml, tests/e2e/a11y-crawl.mjs, client/src | T-014
- T-016 | ready | P1 | Wire the RTL-polish and expired-trial e2e scripts into CI | package.json, ci.yml, two e2e scripts | T-015
- T-017 | ready | P1 | Wire auth-portal and firm-tools e2e into CI | ci.yml, package.json | T-016

### platform

- T-018 | in_progress | P1 | Refresh the deploy runbook and AGENTS.md to the real migration head | DEPLOY-RUNBOOK.md, AGENTS.md | -
- T-036 | ready | P1 | Rerun the migration rehearsal through the head and record it (stop if no Postgres/Docker) | docs/release/rehearsal, MIGRATION-REHEARSAL.md | T-018 | migration
- T-037 | ready | P2 | Unit guard: runbook migration range equals the journal head | tests/unit, DEPLOY-RUNBOOK.md | T-018
- T-038 | ready | P1 | Launch go/no-go checklist at the top of the runbook | DEPLOY-RUNBOOK.md | T-018
- T-039 | blocked on N-03 | P1 | Production smoke against current staging | docs/release (new dated record)

## PR pipeline

<!-- PRs adopted as merge-ready or waiting on CI: #n | department | status | note -->

- #284 | tax | fable_review | CI green, CLEAN; merge after the reviewer approves

## Log

- 2026-11-29 pass 1: the team took over from the earlier loops. Seven PM audits ran. Closed 15 superseded PRs (#61-#66, #80, #82-#84, #86-#88, #122, #251): their changes were already on main/integration, or are being ported.
- 2026-11-29: found the branch flow (features -> claude/eloquent-maxwell-kjxxjc -> release PR -> main). All team PRs now target the integration branch; production releases at most every 12h on green CI.
- 2026-11-29: T-008 to T-013 closed as already fixed (commit fbcb9e3c). T-001 re-scoped after the builder found the real cap (/journal, 1000 entries). Verify-first rule added for PMs and builders.
- 2026-11-29: 10/10 slots busy (9 builders, 1 Fable review).
