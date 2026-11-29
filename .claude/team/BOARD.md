# Team board

The chief of staff (`/chief`, running as `/loop /chief`) is the only writer of this file, except
`## Settings`, `## Owner goals` and answers under `## Needs owner`, which the owner edits. Work that
needs the owner waits; everything else keeps moving.

## Settings

- paused: no
- max_agents: 10
- max_builders: 6 <!-- builders share this machine; above ~6 the DB harness times out. Heavy checks run in CI. -->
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

- a3dd54ef | builder | reporting | T-051 | 2026-11-29
- (new) | reviewer | ai | T-048 #317 | 2026-11-29
- (new) | builder | ai | T-049 (based on #317) | 2026-11-29
- (new) | reviewer | ai | T-052 #318 | 2026-11-29

## Backlog

<!-- id | status | priority | title | files | depends_on | branch | PR. Briefs come from the PM reports; the chief writes the full builder brief at dispatch. -->

### ledger

- T-006 | done (#279 merged) | P1 | Bring #279 credit-note shared-tier fix up to the integration branch | invoice-posting.service.ts, tests/db/credit-note-shared-tier.test.ts | - | loop2/credit-note-shared-tier-supply-type | #279 | high-risk
- T-007 | done (#203 merged 13:35Z, before its CI finished; owner approved N-12 the same minute; integration-branch CI to confirm) | P1 | Merge integration into #203 and renumber its quantity migration to the next free number on the integration branch | migrations/, shared/schema/purchasing.ts, shared/validators/bills.ts, tests/db/bill-line-quantity.test.ts | - | sol/widen-bill-line-quantity | #203 | migration, high-risk
- T-008 to T-013 | done: already fixed by commit fbcb9e3c (VAT settlement in a foreign-currency ledger, A/R reversal netting, tax-point date, idempotent year-end close, partial exemption, bad-debt cap)
- T-044 | blocked: replan (builder proved the gap exists only when the payment period is locked or an explicit date is passed; the default reversal is back-dated and consistent; a fix must also change sales-tax-point.ts and vat-adjustments 'surviving payment' readers, >300 lines; needs a pm-ledger plan split) | P2 | Keep invoice-payment history after a payment reversal (row is deleted today; aging as-of between payment and reversal disagrees with GL 1040) | invoice-payment.service.ts, tests/db/invoice-payment-reversal-history.test.ts, settlement readers | - | high-risk
- T-047 | ci (PM accepted with a full hand trace; test-only diff, chief skips Fable; #306) | P2 | Credit-note follow-ups from Fable on #279: DB test pinning the multi-leg mixed-note limitation (no posting on another account's leg, lines-less final credit clears, per-cost-centre asserts); later persist the per-leg per-type split at posting time | tests/db/credit-note-shared-tier.test.ts | T-006 | high-risk
- T-045 | ci (Fable approved; 2 minor: copy says 'Set salaries first', reimbursement-only zero run; #305) | P1 | Refuse approving an all-zero payroll run clearly (422 PAYROLL_RUN_ZERO_PAY, not raw TOO_FEW_LINES) | payroll/runs.ts, tests/db/payroll-runs.test.ts | - | high-risk
- re-audit 2026-11-29 (verify-first) closed as fixed: write-off reinstatement aging, bill payment void, GL vs TB above 25k rows, foreign credit-refund FX, Box 9/10, posting-vs-filing race, import numbering, VATFiling dates; credit card = liability is correct; backdated-journal confirm is P2 polish.
- old note (done by the re-audit): Unverified: #83 findings 11-16 (aging dates for write-off reinstatement and payment void, GL closing balance over 25k rows vs trial balance, foreign credit-refund FX leg, Box 9/10 split); from the closed launch PRs: posting-vs-filing race, invoice numbering after imports, backdated-journal confirm, zero-salary payroll, VAT dates a day late on VATFiling.tsx, credit card as a liability account.

### tax

- T-019 | done (#302 merged) | P1 | Finish #286: share the bad-debt recovery test with the relief list | vat-engine.ts, vat-adjustments.service.ts, tests/db | - | codex/vat201-bad-debt | #286 | high-risk
- T-020 | ci (Fable fixes applied as written, chief accepts without re-review; #297) | P0 | Re-run PINT AE and ASP mock dry run after the rounding change | einvoice tests, asp-sandbox-runbook.md | - | agent/T-020-pint-ae-rounding-check | #297 | high-risk
- T-021 | ci (Fable fixes applied as written: advisory item, Peppol ID copy dropped, DB case added; #296, agent/T-021-einvoice-no-trn-readiness; scheme part waits on N-05) | P0 | Readiness warning for buyers without a TRN before e-invoice submit | einvoice/readiness.ts, einvoice.service.ts, en/ar einvoicing catalogs, tests/unit
- T-022 | blocked on N-03 | P1 | Verify S04 appointment gating on staging | RELEASE-REGISTER S04 row
- PR #284 | done (merged into integration)
- T-040 | done (#304 merged) | P2 | #284 follow-ups from Fable: fix the stagger test header (reminded-only rows are deleted), assert kept rows (length 2) and unchanged firm risk in the 1 January test, add ORDER BY event_date to the VAT row read in cashflow-forecast.service.ts:346 | tests/db/compliance-calendar-stagger-change.test.ts, server/services/cashflow-forecast.service.ts | #284 merged
- note for next audit: filing evidence, stale VAT return at submit, VAT return part-payments, FAF one-year cap (from the closed launch PRs).

### reporting

- T-001 | done (#293 merged) | P1 | Notice when the Reports Ledger tab is built from the capped /journal (1000 entries) | reports hooks, LedgerTab, KPIs, en/ar, tests/unit | - | agent/T-001-gl-truncation-notice
- T-002 | ci (retry 1 pushed: count sends by outboxId; #291) | P1 | DB test for scheduled report delivery end to end | tests/db/report-delivery-outbox.test.ts | - | agent/T-002-report-delivery-e2e-test
- T-003 | done: no-op (A/P aging already shares StatementDownloads, header export and as-of control with A/R) | P2 | Period, basis and export shell for A/P aging | reportCatalog.ts, A/P aging view, report header, en/ar | -
- T-004 | split -> T-051 (cost-centre P&L period, P1) and T-053 (FX page basis caption, P2 after T-005) | P2 | Report shell for FX exposure and Cost Center P&L | reportCatalog.ts, report header, en/ar | T-003
- T-005 | ci (retry 1: reuses indicator hints via dataBasisHintKey, consolidated-statements uncaptioned, unknown id renders nothing; #311) | P2 | Basis captions for snapshot and proxy reports | reportCatalog.ts, reports tabs, ar-catalog overlay | -
- rejected: "Verify Reporting launch gates" (main CI already runs them, all green).
- note for next audit: proforma PDF, CSV links on report screens, customer credit balances on A/R ageing.

### firm

- T-028 | ci (retry 2 pushed: service imported inside the test; #292) | P0 | Capture referral code at signup and record the referral | signup handler, referrals routes/storage, register page, tests/db | -
- T-029 | ready (after #292 merges; also record/activate referrals only after email verification, in signup capture and track-signup, per Fable) | P0 | Harden referral track-signup (crypto codes, idempotent per code+email, rate limit) | referrals.routes.ts, storage/engagement.ts, tests/db | T-028
- T-030 | done (#295 merged) | P0 | Public enquiry form on the marketing site | marketing Forms/EnquiryForm, en/ar marketing catalogs, tests/unit | -
- T-031 | ci (retry 1: Arabic eyebrow, showing N of total + load more, ENQ helper in shared/, polish; #310) | P1 | NR admin prospects and tasks screen over /api/internal/growth | client/src/pages/admin, adminConsole en/ar, tests/unit | T-030
- T-050 | ready | P2 | Find growth prospects by contact email or ENQ reference (q in listProspects matches ENQ prefix via inbound_form touch id and growth_prospect_contacts.email_normalized; no email in list response) | server/services/growth/prospects.ts, shared/enquiry-reference.ts, tests/db/growth-prospects-search.test.ts | T-031 | tenancy
- T-051 | in_progress | P1 | Cost Center profitability period filter (server already takes from/to; client passes none) | client/src/pages/CostCenters.tsx, locale, tests | - | -
- T-052 | fable_review (all 23 hasCompanyAccess failures in server/routes/ai/ -> 404 COMPANY_NOT_FOUND; depends on #312; #318) | P2 | AI handlers return 404 (not 403 COMPANY_ACCESS_DENIED) for another tenant company id in body: forecast-classifier.ts autopilot + classifier-config, assistant.ts /api/ask | server/routes/ai/*.ts, tests | T-027 | tenancy, high-risk
- T-053 | ready | P2 | Basis caption on /exchange-rates for fx-gains-losses via ReportBasisCaption | client/src/pages/ExchangeRates.tsx, test | T-005 | -
- T-054 | ci (chief reviewed: 2 files +3/-1, endpoints read server/reporting; #315) | P2 | consolidated-statements dataBasis snapshot_proxy -> ledger (reads server/reporting P&L and BS) + report-page-split pin | reportCatalog.ts, tests/unit/report-page-split.test.ts | - | -
- T-055 | ready | P2 | Consolidated statements client fallback (no company group) sums entity base-currency figures with no FX; convert via the server FX path or refuse mixed currencies instead of only flagging "FX review" | client/src/pages/reports/model/reportDocuments.ts (~L400), tests/unit | T-054 | FX, high-risk
- T-056 | ready | P2 | ai-gl.routes.ts returns 403 COMPANY_ACCESS_DENIED at lines ~46,103,132,170,201,245; return 404 COMPANY_NOT_FOUND like server/routes/ai/ | server/routes/ai-gl.routes.ts, tests | T-048, T-049 | tenancy, high-risk
- T-032 | ready | P1 | Founder growth dashboard over the C4 API | client/src/pages/admin, adminConsole en/ar, tests/unit | T-031
- T-033 | ci (import fix and real-registry unit test pushed; #300) | P1 | Register the prospect retry job with a batch cap and overlap guard | growth/prospect-sync.ts, job registry, tests/db | -
- T-034 | ci (retry 2: DAILY_CAP_REACHED en/ar copy added; #303) | P1 | Operator send cap (default 0) on the growth dispatch gate | growth/task-dispatch.ts, validators, tests/unit | -
- T-042 | ci (chief reviewed redo: shared TurnstileWidget, token only when present, CAPTCHA_FAILED outcome, en/ar copy; #309) | P2 | Enquiry form: render Turnstile and send captchaToken when TURNSTILE_SECRET_KEY is set (verifyCaptcha fails closed) | EnquiryForm.tsx, enquiry-submit.ts, tests/unit | T-030
- T-043 | ci (chief reviewed: 6-line scoped CSS, logical properties; #308) | P2 | Check /en/contact and /ar/contact layout: EnquiryForm is a third child of the two-column phase-split grid | LaunchPages.tsx | T-030
- T-046 | ready | P2 | Referral follow-ups from Fable on #292: referral row and counter bump in one transaction; cap referrer notifications per code per day; carry referralCode through OAuth sign-up | referral-signup.ts, RegisterForm/OAuth flow, tests | T-028
- T-035 | ready | P2 | Auto-classify demo companies; emit entity_lost on loss paths | growth/activation-ledger.ts, activation-timeline.ts, tests/db | - | high-risk (money)

### ai

- T-023 | done (#264 merged) | P1 | Finish #264: flag Net Total receipts that have a Change line (one-function fix + 4 corpus rows) | receipt-tender.ts or receipt-ocr-parser.ts, corpus.json, tests/unit | - | loop2/receipt-net-total-corpus | #264
- T-024 | ci (PM accepted, corpus passes; #313) | P2 | Flag tender above Net Total on zero-VAT receipts; guard the 21 x VAT split-tender rule | receipt-tender.ts, receipt-ocr-parser.ts, corpus.json | T-023
- T-025 | done (#299 merged) | P1 | Extend the AI degradation test to every AI route (no 500 without a key) | tests/integration/ai-degradation.test.mjs | -
- T-026 | done (#301 merged) | P1 | DB test for autonomous GL posting guard rails (confidence, period lock, tenancy, idempotent) | tests/db/ai-gl-posting-guards.test.ts | - | high-risk
- T-041 | ci (PM accepted; #307) | P2 | Receipt Change-line follow-ups from T-023 review: unreadable Change amount falls back to raw tenders (false-positive path); reword the parser review note that says "and no Change line is printed" | receipt-tender.ts, receipt-ocr-parser.ts, corpus.json | T-023
- T-048 | fable_review (#317) | P1 | Return 404 for another tenant AI GL queue item (QUEUE_ITEM_NOT_FOUND only; other codes stay 400); update the 400 pin in tests/db/step1-r2-ai-gl-feedback-codes.test.ts and tighten the T-026 test | server/routes/ai-gl.routes.ts, two tests/db files | T-026 | tenancy, high-risk
- T-049 | in_progress (based on #317) | P1 | AI GL queue can post one item twice: idempotency key is per (item, mode, account), autopilot UPDATE has no status condition, correct/reject ignore an already-posted draft. Claim the row (conditional UPDATE ... WHERE status = pending_review RETURNING, or SELECT FOR UPDATE inside withLedgerTx), one key per item, refuse or reverseEntry when the linked entry is already posted; add accept-vs-autopilot race, soft-lock autopilot and bank-linked item tests | server/services/autonomous-gl.service.ts, tests/db/ai-gl-posting-guards.test.ts | T-026 | ledger, tenancy, high-risk
- T-027 | ci (PM accepted; tenancy checked, handlers call hasCompanyAccess; #312) | P2 | aiLimiter and strictBody on the remaining AI routes | ai.routes.ts, ai/bodies.ts, ai/forecast-classifier.ts, ai/assistant.ts, route-module-split test | -

### frontend

- T-014 | done (#294 merged) | P0 | Run the Arabic runtime and public crawls in CI | ci.yml, docs/testing-runtime.md, locale catalogs | - | fix: public crawl fails only on /pricing (bareMarketingRedirect sends it to /en, ltr); in tests/e2e/arabic-runtime-crawl.mjs PUBLIC_ONLY crawl /ar/pricing instead (do not edit launch-routes.mjs, broken-path-sweep shares it); runtime step already green
- T-015 | ci (wiring only, no fixes; violations will show in CI; #316) | P1 | npm scripts and CI steps for the axe a11y crawl (+ fixes) | package.json, ci.yml, tests/e2e/a11y-crawl.mjs, client/src | T-014
- T-016 | ready | P1 | Wire the RTL-polish and expired-trial e2e scripts into CI | package.json, ci.yml, two e2e scripts | T-015
- T-017 | ready | P1 | Wire auth-portal and firm-tools e2e into CI | ci.yml, package.json | T-016

### platform

- T-018 | done (#290 merged) | P1 | Refresh the deploy runbook and AGENTS.md to the real migration head (0166 on integration) | DEPLOY-RUNBOOK.md, AGENTS.md | - | agent/T-018-runbook-migration-head | #290 | chief reviewed the docs diff: accept
- T-036 | ready (replan: no Docker/Postgres on this machine; CI DB harness job runs `npm run test:migration-rehearsal` on Postgres 16, so record the rehearsal from the log of the first green DB-harness run whose base includes 0167, citing the run URL) | P1 | Rerun the migration rehearsal through the head and record it (stop if no Postgres/Docker) | docs/release/rehearsal, MIGRATION-REHEARSAL.md | T-018 | migration
- T-037 | ci (chief reviewed: test-only, source-inspection comment present; #314) | P2 | Unit guard: runbook migration range equals the journal head | tests/unit, DEPLOY-RUNBOOK.md | T-018
- T-038 | done (#298 merged) | P1 | Launch go/no-go checklist at the top of the runbook | DEPLOY-RUNBOOK.md | T-018
- T-039 | blocked on N-03 | P1 | Production smoke against current staging | docs/release (new dated record)

## PR pipeline

<!-- PRs adopted as merge-ready or waiting on CI: #n | department | status | note -->

- #300 T-033 | firm | ci | PM accepted; merge when DB harness green
- #292 T-028 | firm | ci | Fable approved
- #297 T-020 | tax | ci | Fable fixes applied
- #296 T-021 | tax | ci | Fable fixes applied
- #307 T-041 | ai | ci | PM accepted
- #306 T-047 | ledger | ci | PM accepted; merge when DB harness green
- #308 T-043 | frontend | ci | chief reviewed CSS
- #305 T-045 | ledger | ci | Fable approved
- #312 T-027 | ai | ci | PM accepted
- #313 T-024 | ai | ci | PM accepted
- #314 T-037 | platform | ci | chief reviewed
- #309 T-042 | frontend | ci | chief reviewed redo
- #311 T-005 | reporting | ci | PM fixes applied
- #310 T-031 | firm | ci | PM fixes applied
- #315 T-054 | reporting | ci | chief reviewed
- #316 T-015 | frontend | ci | wiring only
- #318 T-052 | ai | ci | chief reviewed; merge after #312
- #317 T-048 | ai | fable_review |
- #291 T-002 | reporting | ci | retry pushed
- #303 T-034 | firm | ci | docs fix pushed

## Log

- 2026-11-29 pass 1: the team took over from the earlier loops. Seven PM audits ran. Closed 15 superseded PRs (#61-#66, #80, #82-#84, #86-#88, #122, #251): their changes were already on main/integration, or are being ported.
- 2026-11-29: found the branch flow (features -> claude/eloquent-maxwell-kjxxjc -> release PR -> main). All team PRs now target the integration branch; production releases at most every 12h on green CI.
- 2026-11-29: T-008 to T-013 closed as already fixed (commit fbcb9e3c). T-001 re-scoped after the builder found the real cap (/journal, 1000 entries). Verify-first rule added for PMs and builders.
- 2026-11-29: 10/10 slots busy (9 builders, 1 Fable review).
- 2026-11-29: T-018 opened #290 (docs; chief reviewed, waiting on CI). Fable approved #284 with 3 minor findings (-> T-040); merge retrying because GitHub's API is timing out. T-011 and T-009 confirmed no-op. Started T-021 and T-023 (#264).
- 2026-11-29: merged #284 (compliance calendar) and #290 (T-018 runbook) into integration. PM accepted T-002 (#291) and T-001 (#293) -> ci. T-028 (#292) back to builder with 2 test fixes. Builders opened #294 (T-014), #295 (T-030), #296 (T-021), #297 (T-020); updated #279, #286, #264. Started 5 PM reviews and builders T-028 fix, T-025, T-033, T-034, T-038 (10/10, 5 builders).
- 2026-11-29: PM accepted T-023 (#264) -> ci; follow-ups -> T-041. Started builder T-026.
- 2026-11-29: PM accepted T-006 (#279; cost-centre scratch failure is from an old file version, not a bug) -> Fable review started.
- 2026-11-29: PM accepted T-030 (#295) -> ci; follow-ups T-042, T-043. Started ledger re-audit (verify-first).
- 2026-11-29: T-014 (#294): Arabic runtime crawl green in CI; public crawl fails on /pricing redirect only -> fix ticket queued (builder slots full).
- 2026-11-29: T-038 opened #298 (go/no-go checklist, 29 lines; chief reviewed: accept) -> ci. Started T-014 fix builder.
- 2026-11-29: T-028 fixes pushed to #292 -> Fable review. Started T-007 (#203 migration renumber).
- 2026-11-29: #291 DB harness FAILED (log pending). Fable approved T-028 (#292) -> ci. Ledger re-audit: 2 real P1s (T-044, T-045), 8 leads closed as fixed. Chief opened #302 for T-019. Builders opened #299 (T-025), #300 (T-033), #301 (T-026), #303 (T-034); T-014 fix pushed. Started Fable tax review, PM reviews ai/firm x2, builders T-044, T-045, T-040.
- 2026-11-29: #291 DB harness failed on its own new test (3 entries, expected 1) -> T-002 retry. Fable approved T-006 (#279) -> ci, follow-ups T-047. PM: T-034 needs env docs, T-025 needs a source-inspection comment, T-026 accepted -> Fable; new T-048 (AI GL 404). T-044 stopped by the builder: narrow gap, wider fix -> replan, P2.
- 2026-11-29: merged #264 (T-023 receipts), #279 (T-006 credit notes), #293 (T-001 ledger cap notice) into integration. Fable: changes_needed on #302, #296, #297 -> retries. #300 CI failed (Boot gate, E2E) -> PM diagnosing. T-002, T-034, T-025 fixes pushed -> ci.
- 2026-11-29: T-045 opened #305, T-007 pushed #203 (0167) -> ledger PM review. PM accepted T-040 (#304) -> ci. Started T-047, T-041.
- 2026-11-29: #300 root cause: missing job-registry import in prospect-sync.ts (ReferenceError at boot) -> T-033 retry.
- 2026-11-29: Ledger PM: T-007 (#203) accepted, needs owner (N-12) -> Fable review; T-045 (#305) fix (gratuity-only runs).
- 2026-11-29: Fable approved T-026 (#301) -> ci; found a real double-post race in the AI GL queue -> T-049 (P1). T-020 fixes pushed -> ci. Started T-045 retry.
- 2026-11-29: merged #295 (T-030 enquiry form) and #298 (T-038 go/no-go checklist). #292 DB test file fails to load in CI -> T-028 retry 2. Fable changes_needed on #203 (runbook pre-flight, lock_timeout) -> T-007 retry. T-019, T-021, T-033 fixes pushed -> ci. Builders opened #306 (T-047), #307 (T-041). Started T-031, T-043, T-003.
- 2026-11-29: PM accepted T-041 (#307) -> ci. T-045 retry pushed -> Fable review.
- 2026-11-29: PM accepted T-047 (#306) -> ci. CI queue is slow (most PRs still queued).
- 2026-11-29: T-003 closed as no-op (premise false). Started T-005 with a T-004 check.
- 2026-11-29: Fable approved #305 (T-045) -> ci. T-028 retry 2 pushed (#292) -> ci. CI still pending on all pipeline PRs. Started T-042, T-027.
- 2026-11-29: T-043 opened #308 (contact form full-row CSS) -> ci. Started T-024.
- 2026-11-29: T-007 retry 1 pushed to #203 -> Fable re-check. Rehearsal script list ends at 0166 -> noted on T-036.
- 2026-11-29: Fable approved #203 re-check (T-007); merge still held for N-12. Rehearsal list gap is not a coverage gap (journal-driven).
- 2026-11-29: Owner approved N-12. #203 shows merged 13:35Z by the repo account while its CI was still pending (not by the chief). T-042 opened #309 -> pm-frontend review. Before production, run the runbook 0167 pre-flight count.
- 2026-11-29: T-031 opened #310 (admin growth screen, ~550 lines) -> pm-firm review.
- 2026-11-29: Started T-037 (runbook head guard).
- 2026-11-29: T-005 opened #311 -> pm-reporting review; T-004 gap confirmed -> replan. PM rejected #309 (T-042): commit had only the test, source missing; T-024 receipt edits found in the T-042 worktree -> asked T-024 builder to stay in its worktree; T-042 redo after cleanup.
- 2026-11-29: pm-firm: T-031 fix (3 items) -> retry 1; new T-050 (prospect search). T-042 redo started in a fresh worktree.
- 2026-11-29: T-027 opened #312 (strictBody on 4 AI write routes) -> pm-ai review with tenancy check.
- 2026-11-29: Stash mix-up: git stash is shared across worktrees; T-024 had popped the T-042 stash. T-042 stash restored (6d68b9db), T-042 worktree cleaned, builder.md now bans git stash. T-024 opened #313 -> pm-ai. T-027 #312 accepted -> ci; new T-052 (AI 403 -> 404). pm-reporting: T-005 fix -> retry; T-004 split into T-051 (started) and T-053.
- 2026-11-29: merged #294 (T-014), #301 (T-026), #302 (T-019), #304 (T-040), #299 (T-025). #303 unit failure -> T-034 retry 2. T-024 #313 and T-037 #314 -> ci. Started T-052.
- 2026-11-29: T-042 redo pushed to #309 (3 files) -> ci. Started T-048.
- 2026-11-29: T-005 retry pushed (#311) -> ci. New T-054 (consolidated-statements basis) started.
- 2026-11-29: T-031 retry pushed (#310) -> ci. Started T-036 (stops if no Postgres/Docker).
- 2026-11-29: T-036 cannot run locally (no Docker/Postgres). Replanned to record from the CI migration-rehearsal step.
- 2026-11-29: T-034 retry 2 pushed (#303, DAILY_CAP_REACHED copy) -> ci. T-031 UI already maps that code.
- 2026-11-29: T-054 opened #315 -> ci; new T-055 (consolidation fallback sums mixed currencies). Started T-015.
- 2026-11-29: T-015 opened #316 -> ci. T-048 opened #317 -> Fable. Started T-049 on top of #317.
- 2026-11-29: Board header repaired (a status script had prepended rows). T-052 opened #318 (23 AI 403s -> 404) -> ci after #312; new T-056 (ai-gl 403s).
