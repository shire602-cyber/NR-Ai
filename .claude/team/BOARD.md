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


- N-14 (platform): is Redis (Upstash or Railway Redis) provisioned for production, and is FRONTEND_URL set to the final public domain on Railway? T-061 makes production refuse to boot without them, so both must be set before the next release deploys. Also: is a healthcheck path (/health/ready) set on the Railway service? Without one a failed boot may not keep the previous release serving.
- N-16 (firm/growth): referrals now count only after the new user verifies their email, and verification mail is only sent when Resend or SMTP is configured. Is an email provider configured for production? If not, no referral would ever count or pay. Recommended: yes, configure the provider before launch (it is also needed for password reset); otherwise say whether referrals should count without verification when no provider exists. (Platform PM adds: is the sending domain in RESEND_FROM verified with SPF and DKIM?)
- N-17 (platform): is Railway Postgres backup or point-in-time recovery on for production, and has one restore been tested? RELEASE-REGISTER S07 is still blocked on operator backup evidence. Railway setting, not code.
- N-18 (platform): set a dedicated TOKEN_ENCRYPTION_KEY in production before launch? Without it the secret vault falls back to SESSION_SECRET (server/services/secret-vault.ts:21), so rotating the session secret later breaks stored integration and backup secrets. Recommended: yes, set it before the first release.

- N-13 (firm/growth): growth metrics count demo companies unless an admin classifies them by hand (no demo marker exists). Options: (a) keep manual classification (recommended for launch), (b) add a demo flag column (migration ticket), (c) a name-pattern rule. Also, should trial expiry count as a lost customer (needs a nightly sweep job)? Recommended: (a) and no for now.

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

- a0300783 | builder | firm | T-029 retry 1 (caller-only referee, verified from users.email_verified, uniform response) | 2026-11-29
- a1d6517e | reviewer | reporting | T-055 #328 re-review (retry 2, fc1ca101) | 2026-11-29
- (new) | builder | frontend | T-073 (onboarding VAT stagger) | 2026-11-29
- (new) | builder | platform | T-071 (socket auth) | 2026-11-29

## Backlog

<!-- id | status | priority | title | files | depends_on | branch | PR. Briefs come from the PM reports; the chief writes the full builder brief at dispatch. -->

### ledger

- T-006 | done (#279 merged) | P1 | Bring #279 credit-note shared-tier fix up to the integration branch | invoice-posting.service.ts, tests/db/credit-note-shared-tier.test.ts | - | loop2/credit-note-shared-tier-supply-type | #279 | high-risk
- T-007 | done (#203 merged 13:35Z, before its CI finished; owner approved N-12 the same minute; integration-branch CI to confirm) | P1 | Merge integration into #203 and renumber its quantity migration to the next free number on the integration branch | migrations/, shared/schema/purchasing.ts, shared/validators/bills.ts, tests/db/bill-line-quantity.test.ts | - | sol/widen-bill-line-quantity | #203 | migration, high-risk
- T-008 to T-013 | done: already fixed by commit fbcb9e3c (VAT settlement in a foreign-currency ledger, A/R reversal netting, tax-point date, idempotent year-end close, partial exemption, bad-debt cap)
- T-044 | blocked: replan (builder proved the gap exists only when the payment period is locked or an explicit date is passed; the default reversal is back-dated and consistent; a fix must also change sales-tax-point.ts and vat-adjustments 'surviving payment' readers, >300 lines; needs a pm-ledger plan split) | P2 | Keep invoice-payment history after a payment reversal (row is deleted today; aging as-of between payment and reversal disagrees with GL 1040) | invoice-payment.service.ts, tests/db/invoice-payment-reversal-history.test.ts, settlement readers | - | high-risk
- T-047 | done (#306 merged) | P2 | Credit-note follow-ups from Fable on #279: DB test pinning the multi-leg mixed-note limitation (no posting on another account's leg, lines-less final credit clears, per-cost-centre asserts); later persist the per-leg per-type split at posting time | tests/db/credit-note-shared-tier.test.ts | T-006 | high-risk
- T-045 | done (#305 merged) | P1 | Refuse approving an all-zero payroll run clearly (422 PAYROLL_RUN_ZERO_PAY, not raw TOO_FEW_LINES) | payroll/runs.ts, tests/db/payroll-runs.test.ts | - | high-risk
- re-audit 2026-11-29 (verify-first) closed as fixed: write-off reinstatement aging, bill payment void, GL vs TB above 25k rows, foreign credit-refund FX, Box 9/10, posting-vs-filing race, import numbering, VATFiling dates; credit card = liability is correct; backdated-journal confirm is P2 polish.
- old note (done by the re-audit): Unverified: #83 findings 11-16 (aging dates for write-off reinstatement and payment void, GL closing balance over 25k rows vs trial balance, foreign credit-refund FX leg, Box 9/10 split); from the closed launch PRs: posting-vs-filing race, invoice numbering after imports, backdated-journal confirm, zero-salary payroll, VAT dates a day late on VATFiling.tsx, credit card as a liability account.

### tax

- T-019 | done (#302 merged) | P1 | Finish #286: share the bad-debt recovery test with the relief list | vat-engine.ts, vat-adjustments.service.ts, tests/db | - | codex/vat201-bad-debt | #286 | high-risk
- T-020 | done (#297 merged) | P0 | Re-run PINT AE and ASP mock dry run after the rounding change | einvoice tests, asp-sandbox-runbook.md | - | agent/T-020-pint-ae-rounding-check | #297 | high-risk
- T-021 | done (#296 merged) | P0 | Readiness warning for buyers without a TRN before e-invoice submit | einvoice/readiness.ts, einvoice.service.ts, en/ar einvoicing catalogs, tests/unit
- T-022 | blocked on N-03 | P1 | Verify S04 appointment gating on staging | RELEASE-REGISTER S04 row
- PR #284 | done (merged into integration)
- T-040 | done (#304 merged) | P2 | #284 follow-ups from Fable: fix the stagger test header (reminded-only rows are deleted), assert kept rows (length 2) and unchanged firm risk in the 1 January test, add ORDER BY event_date to the VAT row read in cashflow-forecast.service.ts:346 | tests/db/compliance-calendar-stagger-change.test.ts, server/services/cashflow-forecast.service.ts | #284 merged
- note for next audit: filing evidence, stale VAT return at submit, VAT return part-payments, FAF one-year cap (from the closed launch PRs).

### reporting

- T-001 | done (#293 merged) | P1 | Notice when the Reports Ledger tab is built from the capped /journal (1000 entries) | reports hooks, LedgerTab, KPIs, en/ar, tests/unit | - | agent/T-001-gl-truncation-notice
- T-002 | done (#291 merged) | P1 | DB test for scheduled report delivery end to end | tests/db/report-delivery-outbox.test.ts | - | agent/T-002-report-delivery-e2e-test
- T-003 | done: no-op (A/P aging already shares StatementDownloads, header export and as-of control with A/R) | P2 | Period, basis and export shell for A/P aging | reportCatalog.ts, A/P aging view, report header, en/ar | -
- T-004 | split -> T-051 (cost-centre P&L period, P1) and T-053 (FX page basis caption, P2 after T-005) | P2 | Report shell for FX exposure and Cost Center P&L | reportCatalog.ts, report header, en/ar | T-003
- T-005 | ci (retry 1: reuses indicator hints via dataBasisHintKey, consolidated-statements uncaptioned, unknown id renders nothing; #311) | P2 | Basis captions for snapshot and proxy reports | reportCatalog.ts, reports tabs, ar-catalog overlay | -
- rejected: "Verify Reporting launch gates" (main CI already runs them, all green).
- note for next audit: proforma PDF, CSV links on report screens, customer credit balances on A/R ageing.

### firm

- T-028 | done (#292 merged) | P0 | Capture referral code at signup and record the referral | signup handler, referrals routes/storage, register page, tests/db | -
- T-029 | in_progress (retry 1: Fable changes_needed - track-signup trusted a caller-typed email (credit theft, enumeration, pre-claim), activation missed OAuth/portal verification; chief design: caller-only referee, active derived from users.email_verified; #331) | P0 | Harden referral track-signup (crypto codes, idempotent per code+email, rate limit) | referrals.routes.ts, storage/engagement.ts, tests/db | T-028
- T-030 | done (#295 merged) | P0 | Public enquiry form on the marketing site | marketing Forms/EnquiryForm, en/ar marketing catalogs, tests/unit | -
- T-031 | ci (retry 2 pushed 3d0a637b: /admin/growth in spa-paths + launch-routes, ar brand names transliterated; chief reviewed; #310) | P1 | NR admin prospects and tasks screen over /api/internal/growth | client/src/pages/admin, adminConsole en/ar, tests/unit | T-030
- T-050 | ready (start after #310 merges: needs its shared/enquiry-reference.ts) | P2 | Find growth prospects by contact email or ENQ reference (q in listProspects matches ENQ prefix via inbound_form touch id and growth_prospect_contacts.email_normalized; no email in list response) | server/services/growth/prospects.ts, shared/enquiry-reference.ts, tests/db/growth-prospects-search.test.ts | T-031 | tenancy
- T-051 | ci (retry 1: default period follows company fiscal year after load, tested at month 4; export Period row stays English like TOTAL; #319) | P1 | Cost Center profitability period filter (server already takes from/to; client passes none) | client/src/pages/CostCenters.tsx, locale, tests | - | -
- T-052 | done (#318 merged) | P2 | AI handlers return 404 (not 403 COMPANY_ACCESS_DENIED) for another tenant company id in body: forecast-classifier.ts autopilot + classifier-config, assistant.ts /api/ask | server/routes/ai/*.ts, tests | T-027 | tenancy, high-risk
- T-053 | ready | P2 | Basis caption on /exchange-rates for fx-gains-losses via ReportBasisCaption | client/src/pages/ExchangeRates.tsx, test | T-005 | -
- T-054 | done (#315 merged 13:57Z by the repo account before CI finished) | P2 | consolidated-statements dataBasis snapshot_proxy -> ledger (reads server/reporting P&L and BS) + report-page-split pin | reportCatalog.ts, tests/unit/report-page-split.test.ts | - | -
- T-055 | fable_review (retry 2 pushed fc1ca101: non-AED roll-up has no amount, Mixed currencies row, stronger card tests; no tsc ever ran, CI only; #328) | P2 | Consolidated statements client fallback (no company group) sums entity base-currency figures with no FX; convert via the server FX path or refuse mixed currencies instead of only flagging "FX review" | client/src/pages/reports/model/reportDocuments.ts (~L400), tests/unit | T-054 | FX, high-risk
- T-056 | ci (Fable approved; handler checks are the real gate for admin/NRA firm bypass callers, PR body being corrected; #330) | P2 | ai-gl.routes.ts returns 403 COMPANY_ACCESS_DENIED at lines ~46,103,132,170,201,245; return 404 COMPANY_NOT_FOUND like server/routes/ai/ | server/routes/ai-gl.routes.ts, tests | T-048, T-049 | tenancy, high-risk
- T-057 | ready (start after #328 merges: same client/src/lib/export.ts) | P3 | Cost-centre Excel export sheet is English-only (sheet name, headers, TOTAL, Period row); localise via existing keys | client/src/lib/export.ts, tests | T-051 | -
- T-058 | ci (Fable approved 904ac54b; merge when 6/6 green; #325) | P0 | Firm bulk VAT queue (/api/firm/bulk/vat-queue) sums invoice/receipt header VAT with max(0); compute from computeVat201 box 14 signed, refunds negative | server/routes/firm-bulk.routes.ts, BulkOperations.tsx, tests/db/firm-bulk-vat-queue.test.ts | - | tax, high-risk
- T-068 | ready | P2 | Bulk VAT queue uses calendar quarters: resolve each company's VAT period (currentVatPeriodForCompany, firm-clients.service.ts:415) when period omitted, return per-row from/to, mark VAT-group members; also from Fable on #325: compute totalSales from vat.boxesFils and convert once with filsToAed; move the row mapper into bulk.service.ts with the engine injectable and test the null/VAT_COMPUTE_FAILED path; add a reverse-charge purchase to the fixture | server/routes/firm-bulk.routes.ts, server/services/firm/bulk.service.ts, BulkOperations.tsx, tests/db/firm-bulk-vat-queue.test.ts, docs/api/firm-bulk.md | T-058 | tax, high-risk
- T-069 | ci (chief reviewed: 3-line filter + unit test that fails on base; no tax-engine code, no Fable; #327) | P1 | Compliance dashboard: vatDue (~line 136) and ctDue (~224) must also exclude status === "dismissed", or kept 'not applicable' rows lower the audit-readiness score from 1 Jan (round-3 must-fix on #284, review 6102172959; #304 did not include it) | server/routes/compliance-dashboard.routes.ts, tests | - | tax
- T-070 | ready (after #326 merges) | P2 | AI GL adopt follow-ups from Fable on #326: entryHasAccount must compare the item side only (non-bank debit>0; bank-linked exclude the bank GL line); after createJournalEntryForQueueItem refuse a non-live (reversed) entry, or key from the latest non-live entry as :replaces:<id>, so a reversed/unmatched entry cannot be replayed or loop on IDEMPOTENCY_KEY_REUSED; reject UPDATE sets journal_entry_id NULL and restore the test assert; add bank-linked failed-corrected and failed-accepted cases | server/services/autonomous-gl.service.ts, tests/db/ai-gl-posting-guards.test.ts | T-066 | ledger, high-risk
- T-071 | in_progress | P1 | Sockets: cookie sessions never connect (socket.service.ts:55-72 reads only auth.token/Authorization; client sends cookie), and the socket check skips type=access, blacklist, tokenVersion, isSessionActive so a refresh/old token can read user:<id> notifications | server/services/socket.service.ts, server/middleware/auth.ts helper, tests/db/socket-auth.test.ts | - | auth, high-risk
- T-072 | ci (pushed with no local checks, node_modules down; chief reads diff after CI; #334) | P1 | Email provider status: log error at production boot when no Resend/SMTP; add emailProvider and blocked_no_provider count to authenticated /health detail | server/index.ts, server/routes/admin-health.routes.ts, tests/unit/admin-health-email.test.ts | - | platform
- T-073 | in_progress | P1 | Onboarding never asks the VAT stagger: vatPeriodStartMonth defaults to 1 (shared/schema/companies.ts:117), so Feb/Mar-stagger filers get January-aligned VAT periods (VATFiling defaultVatPeriod, compliance calendar); add the Select from CompanySettings.tsx:1000-1025 with existing keys | client/src/pages/onboarding/CustomerOnboarding.tsx, tests/unit | - | i18n, tax correctness
- T-074 | ready | P2 | PWA: push icon paths 404 (push-notification.service.ts:77-78, sw.js:122-123 use /icons/*; only /icon-192.png exists), action titles English-only, sw.js has no message handler (CLEAR_CACHE ignored, logout never clears cache), offline.html unused (offline fallback shows manifest JSON); bump CACHE_NAME | client/public/sw.js, server/services/push-notification.service.ts, tests/unit/service-worker-behaviour.test.ts | - | i18n
- T-075 | ready (after T-016, T-017: same ci.yml) | P2 | Wire e2e:customer-links, e2e:sweep, e2e:books-pages, e2e:einvoice-client, e2e:dialog-retry into the CI e2e job (scripts exist, CI never runs them); fix real client-only failures or document a skip with reason | .github/workflows/ci.yml, package.json, docs/testing-runtime.md | T-016, T-017 | -
- T-076 | ready (after #333 merges) | P2 | 0167 follow-ups from Fable on #333: audit-purchase-vat PATCH test no longer reaches the service check INVALID_BILL_QUANTITY (add quantity 100000000 on a changed line -> 400 INVALID_BILL_QUANTITY); template fixture yields VAT 0.00 so it no longer proves recorded VAT is kept (use unit_price 100000 x 0.00004 -> amount 4.00, VAT 0.20); INVALID_BILL_QUANTITY copy in en/ar serverErrors.json still says two decimal places (now four) | tests/db/audit-purchase-vat.test.ts, client/src/locales/{en,ar}/serverErrors.json | T-065 | i18n
- T-077 | ready | P2 | Debit-note create (server/services/bill-payment.service.ts:1533, :1589) accepts tx but reads the bill via pool.query and calls resolveVendor without tx: second connection inside a transaction (pool starvation under load on real Postgres, PGlite deadlock, cannot see own writes); pass tx / ledgerQueryable(tx) through | server/services/bill-payment.service.ts, tests/db | - | ledger, high-risk
- T-059 | ci (Fable approved 64086553; small follow-ups being added: HTTP route test, incomplete rows in toast, PR body; #332) | P0 | Command-center batch VAT (/batch/vat-calculate) sums paid invoices by createdAt quarter with floor 0; use computeVat201 boxes 12/13/14 for the company VAT period | server/routes/firm-command-center.routes.ts, tests/db/firm-command-center-batch-vat.test.ts | T-058 | tax, high-risk
- T-060 | ready | P1 | Guard test: no VAT sums outside server/tax feed a payable/vat figure (allowlist firm-value-ops, bookkeeper-dashboard) | tests/unit/vat-single-source-guard.test.ts | T-058, T-059 | tax
- T-061 | ci (chief reviewed: prod-only exit on missing FRONTEND_URL/Redis, partial Upstash config caught, CI envs set, 5 unit cases; merge to integration when green; release to main gated on N-14; #324) | P0 | Fail production boot when FRONTEND_URL or Redis is missing (blank app / first-use throttle crash otherwise; /health/live checks neither) | server/config/env.ts, tests/unit/env.test.ts, ci.yml boot-gate env | - | -
- T-062 | ready | P1 | Run CI on pushes to the integration branch (on.push.branches lacks claude/eloquent-maxwell-kjxxjc, so merged state is never tested) | .github/workflows/ci.yml | T-061, T-015 (same file) | -
- T-063 | done (#322 merged) | P1 | Document TOKEN_ENCRYPTION_KEY, STORAGE_STRICT, AUTH_PUBLIC_URL, TURNSTILE_*, COMMIT_SHA in .env.example; mark FRONTEND_URL and Redis required in production | .env.example | - | -
- T-064 | ci (chief reviewed: +28/-6 docs, healthcheck /health/ready in table and go/no-go, rollback claim conditional; merge after #324; #329) | P1 | Runbook fixes: /api/version is in server/app.ts and reads VERCEL_ first; missing FRONTEND_URL/Redis now stops boot; add /health/ready to post-deploy checks | docs/release/DEPLOY-RUNBOOK.md | T-061 | -
- T-065 | ci (Fable approved; merge when real-Postgres DB harness green, then every other PR merges the base and reruns; minors -> T-076, T-077; #333) | P0 | Integration DB harness red after #203 (0167): migrations.test header tag, audit-purchase-vat x2 (bill qty precision), einvoice-inbound qty archive, plus W1A-01 PO create 500 | PO create path | - | ledger, high-risk
- T-066 | ci (Fable approved be244552 if real-Postgres DB harness is green; minors -> T-070; #326) | P1 | Fix-forward #320: findQueueEntryId also looks up bank_transaction_matches.idempotency_key ai-gl:<item>; bank-linked failure-injection tests | autonomous-gl.service.ts, tests/db/ai-gl-posting-guards.test.ts | T-049 | ledger, high-risk
- T-067 | ready | P2 | Recover stale AI GL processing claims: nullable claimed_at (migration), sweeper resolves via findQueueEntryId, never creates/posts; runbook manual reset SQL meanwhile | migrations, autonomous-gl.service.ts, job registry, tests/db | T-066 | ledger, migration, high-risk
- T-032 | ready | P1 | Founder growth dashboard over the C4 API | client/src/pages/admin, adminConsole en/ar, tests/unit | T-031
- T-033 | done (#300 merged) | P1 | Register the prospect retry job with a batch cap and overlap guard | growth/prospect-sync.ts, job registry, tests/db | -
- T-034 | ci (retry 2: DAILY_CAP_REACHED en/ar copy added; #303) | P1 | Operator send cap (default 0) on the growth dispatch gate | growth/task-dispatch.ts, validators, tests/unit | -
- T-042 | ci (chief reviewed redo: shared TurnstileWidget, token only when present, CAPTCHA_FAILED outcome, en/ar copy; #309) | P2 | Enquiry form: render Turnstile and send captchaToken when TURNSTILE_SECRET_KEY is set (verifyCaptcha fails closed) | EnquiryForm.tsx, enquiry-submit.ts, tests/unit | T-030
- T-043 | done (#308 merged) | P2 | Check /en/contact and /ar/contact layout: EnquiryForm is a third child of the two-column phase-split grid | LaunchPages.tsx | T-030
- T-046 | ready | P2 | Referral follow-ups from Fable on #292: referral row and counter bump in one transaction; cap referrer notifications per code per day; carry referralCode through OAuth sign-up | referral-signup.ts, RegisterForm/OAuth flow, tests | T-028
- T-035 | blocked: premises false (no demo marker exists, classification is manual by design per GROWTH-RELEASE-LEDGER; entity_lost already emitted on Stripe subscription deleted; other loss paths have no emit point) -> owner N-13 | P2 | Auto-classify demo companies; emit entity_lost on loss paths | growth/activation-ledger.ts, activation-timeline.ts, tests/db | - | high-risk (money)

### ai

- T-023 | done (#264 merged) | P1 | Finish #264: flag Net Total receipts that have a Change line (one-function fix + 4 corpus rows) | receipt-tender.ts or receipt-ocr-parser.ts, corpus.json, tests/unit | - | loop2/receipt-net-total-corpus | #264
- T-024 | ci (PM accepted, corpus passes; #313) | P2 | Flag tender above Net Total on zero-VAT receipts; guard the 21 x VAT split-tender rule | receipt-tender.ts, receipt-ocr-parser.ts, corpus.json | T-023
- T-025 | done (#299 merged) | P1 | Extend the AI degradation test to every AI route (no 500 without a key) | tests/integration/ai-degradation.test.mjs | -
- T-026 | done (#301 merged) | P1 | DB test for autonomous GL posting guard rails (confidence, period lock, tenancy, idempotent) | tests/db/ai-gl-posting-guards.test.ts | - | high-risk
- T-041 | done (#307 merged) | P2 | Receipt Change-line follow-ups from T-023 review: unreadable Change amount falls back to raw tenders (false-positive path); reword the parser review note that says "and no Change line is printed" | receipt-tender.ts, receipt-ocr-parser.ts, corpus.json | T-023
- T-048 | done (#317 merged) | P1 | Return 404 for another tenant AI GL queue item (QUEUE_ITEM_NOT_FOUND only; other codes stay 400); update the 400 pin in tests/db/step1-r2-ai-gl-feedback-codes.test.ts and tighten the T-026 test | server/routes/ai-gl.routes.ts, two tests/db files | T-026 | tenancy, high-risk
- T-049 | done-with-followups (#320 merged outside the loop before Fable re-check; Fable changes_needed: bank-linked adopt gap -> T-066; stale processing -> T-067) | P1 | AI GL queue can post one item twice: idempotency key is per (item, mode, account), autopilot UPDATE has no status condition, correct/reject ignore an already-posted draft. Claim the row (conditional UPDATE ... WHERE status = pending_review RETURNING, or SELECT FOR UPDATE inside withLedgerTx), one key per item, refuse or reverseEntry when the linked entry is already posted; add accept-vs-autopilot race, soft-lock autopilot and bank-linked item tests | server/services/autonomous-gl.service.ts, tests/db/ai-gl-posting-guards.test.ts | T-026 | ledger, tenancy, high-risk
- T-027 | done (#312 merged; its DB harness red came from #203 -> T-065) | P2 | aiLimiter and strictBody on the remaining AI routes | ai.routes.ts, ai/bodies.ts, ai/forecast-classifier.ts, ai/assistant.ts, route-module-split test | -

### frontend

- T-014 | done (#294 merged) | P0 | Run the Arabic runtime and public crawls in CI | ci.yml, docs/testing-runtime.md, locale catalogs | - | fix: public crawl fails only on /pricing (bareMarketingRedirect sends it to /en, ltr); in tests/e2e/arabic-runtime-crawl.mjs PUBLIC_ONLY crawl /ar/pricing instead (do not edit launch-routes.mjs, broken-path-sweep shares it); runtime step already green
- T-015 | done (#316 merged outside the loop before CI) | P1 | npm scripts and CI steps for the axe a11y crawl (+ fixes) | package.json, ci.yml, tests/e2e/a11y-crawl.mjs, client/src | T-014
- T-016 | ready (start after #324 merges: same ci.yml) | P1 | Wire the RTL-polish and expired-trial e2e scripts into CI | package.json, ci.yml, two e2e scripts | T-015
- T-017 | ready | P1 | Wire auth-portal and firm-tools e2e into CI | ci.yml, package.json | T-016

### platform

- T-018 | done (#290 merged) | P1 | Refresh the deploy runbook and AGENTS.md to the real migration head (0166 on integration) | DEPLOY-RUNBOOK.md, AGENTS.md | - | agent/T-018-runbook-migration-head | #290 | chief reviewed the docs diff: accept
- T-036 | ready (replan: no Docker/Postgres on this machine; CI DB harness job runs `npm run test:migration-rehearsal` on Postgres 16, so record the rehearsal from the log of the first green DB-harness run whose base includes 0167, citing the run URL) | P1 | Rerun the migration rehearsal through the head and record it (stop if no Postgres/Docker) | docs/release/rehearsal, MIGRATION-REHEARSAL.md | T-018 | migration
- T-037 | ci (chief reviewed: test-only, source-inspection comment present; #314) | P2 | Unit guard: runbook migration range equals the journal head | tests/unit, DEPLOY-RUNBOOK.md | T-018
- T-038 | done (#298 merged) | P1 | Launch go/no-go checklist at the top of the runbook | DEPLOY-RUNBOOK.md | T-018
- T-039 | blocked on N-03 | P1 | Production smoke against current staging | docs/release (new dated record)

## PR pipeline

<!-- PRs adopted as merge-ready or waiting on CI: #n | department | status | note -->

- #292 T-028 | firm | ci | Fable approved
- #307 T-041 | ai | ci | PM accepted
- #308 T-043 | frontend | ci | chief reviewed CSS
- #313 T-024 | ai | ci | PM accepted
- #314 T-037 | platform | ci | chief reviewed
- #309 T-042 | frontend | ci | chief reviewed redo
- #311 T-005 | reporting | ci | PM fixes applied
- #310 T-031 | firm | ci | PM fixes applied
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
- 2026-11-29: Fable changes_needed on #317 (old sweep test pins 400) -> T-048 retry 1.
- 2026-11-29: T-051 opened #319 -> pm-reporting review.
- 2026-11-29: merged #291 (T-002), #296 (T-021), #297 (T-020), #300 (T-033), #306 (T-047). #315 was merged by the repo account before CI. PM fix on #319 -> T-051 retry. Fable changes_needed on #318 -> T-052 retry (scope decision: keep the documented named-company 403). #305 CI Arabic tanween -> T-045 retry 2.
- 2026-11-29: T-048 retry pushed (#317) -> ci.
- 2026-11-29: T-052 retry pushed (#318) -> ci after #312.
- 2026-11-29: T-049 opened #320 -> Fable.
- 2026-11-29: Started T-055.
- 2026-11-29: T-051 retry pushed (#319) -> ci; export i18n -> T-057 (P3).
- 2026-11-29: T-045 retry 2 pushed (#305) -> ci.
- 2026-11-29: Started T-035; platform and tax PM audits (backlogs low on unblocked work).
- 2026-11-29: Fable changes_needed on #320 (T-049) -> retry 1.
- 2026-11-29: T-035 stopped (premises false) -> N-13. Tax audit: firm bulk VAT queue and command-center batch VAT bypass computeVat201 (P0) -> T-058 (started), T-059, T-060. Chief decision: refund positions show negative/refundable (box 14 signed).
- 2026-11-29: Platform audit: production boots green without FRONTEND_URL/Redis (P0) -> T-061 (started); CI never runs on integration-branch pushes -> T-062; .env.example gaps -> T-063 (started); runbook fixes -> T-064. Owner N-14.
- 2026-11-29: T-055 opened #321 -> Fable.
- 2026-11-29: T-063 opened #322 -> ci.
- 2026-11-29: Fable changes_needed on #321 (T-055) -> retry 1.
- 2026-11-29: T-049 retry 1 pushed -> Fable re-check. W1A-01 PO create 500 seen twice -> T-065 diagnose (suspect #203).
- 2026-11-29: 8 PRs merged outside the loop 14:06-14:15Z (N-15). Integration DB harness red from #203 (0167) -> T-065 widened to fix it (P0). T-061 opened #324. Release to main held until integration is green.
- 2026-11-29: Fable re-check of #320 changes_needed (bank-linked adopt gap), but #320 was already merged -> fix-forward T-066 (started), T-067 sweeper. T-055 retry redirected to a fix-forward PR.
- 2026-11-29: T-058 opened #325 -> Fable.
- 2026-11-29: Fable changes_needed on #325 (T-058) -> retry 1; new T-068 (per-company VAT period). N-15: all four asked sessions deny the 14:06Z merges; question put to owner.
- 2026-11-29: T-066 found T-049's adopt commit 91594bab never reached the integration branch (#320 merged before it was pushed) -> T-066 carries it plus the bank fix.
- 2026-11-29: merged #292 (T-028), #308 (T-043), #307 (T-041), all 6/6 green. #303, #309, #311, #313 DB harness red only from the 0167 base failures (wait for T-065). #314 one unrelated EmailIntake unit failure -> rerun. T-031 retry 2. Started T-029.
- 2026-11-29: Loop 2 denies the 14:06Z merges (all five sessions now deny). New T-069 from loop 2's #284 must-fix (dismissed rows in vatDue/ctDue).
- 2026-11-29: T-066 opened #326 -> Fable. Started T-069.
- 2026-11-29: N-15 resolved: the owner merged #305, #312, #316-#322 by hand at 14:06Z. The loop treats owner merges as final and fixes forward (T-055, T-065, T-066, T-067); before merging the next batch, re-check that a PR's head is on the base (git merge-base --is-ancestor).
- 2026-11-29: T-058 retry 1 pushed to #325 -> Fable re-review.
- 2026-11-29: Fable changes_needed on #326 (T-066) -> retry 1.
- 2026-11-29: Fable approved #325 (T-058) -> ci; minors folded into T-068.
- 2026-11-29: T-031 retry 2 pushed -> ci. Started T-059 (files separate from #325).
- 2026-11-29: T-069 opened #327 -> ci. Started T-056.
- 2026-11-29: T-055 retry 1 opened #328 -> Fable.
- 2026-11-29: chief reviewed #324 (T-061) -> merge when green; release gated on N-14 (Redis + FRONTEND_URL on Railway).
- 2026-11-29: Started T-064 (docs only).
- 2026-11-29: T-064 opened #329 (runbook) -> one wording fix requested. N-14 now also asks about the Railway healthcheck path.
- 2026-11-29: T-056 opened #330 -> Fable (short).
- 2026-11-29: #329 (T-064) -> ci. No free ticket without file overlap: T-057 waits on #328, T-050 on #310, T-053 on #311, T-016 on #324.
- 2026-11-29: Fable approved #330 (T-056) -> ci; changes_needed on #328 (T-055) -> retry 2 (last).
- 2026-11-29: T-066 retry 1 pushed to #326 -> Fable re-review.
- 2026-11-29: Owner rule (relayed by the public-launch session): sessions merge their own PRs once reviewed and CI is green; never send the owner PR links to merge. Owner questions are decisions only.
- 2026-11-29: Fable approved #326 (T-066) -> ci; new T-070 for its minors. T-029 opened #331 -> Fable. #319 red only from the 0167 base failures.
- 2026-11-29: T-059 opened #332 -> Fable.
- 2026-11-29: Fable changes_needed on #331 (T-029) -> retry 1 with chief design. New N-16 (email provider for referral verification).
- 2026-11-29: T-065 opened #333 (fixes the 4 integration DB failures) -> Fable, critical path: every other PR's DB harness is red only from these. Fable approved #332 (T-059) with minors.
- 2026-11-29: Platform PM audit: T-071 (socket auth), T-072 (email status) started; owner items N-17 (backups), N-18 (TOKEN_ENCRYPTION_KEY); N-16 extended with SPF/DKIM.
- 2026-11-29: Frontend PM audit (static checks all clean): T-073 started, T-074 and T-075 ready.
- 2026-11-29: Fable approved #333 (T-065, critical path) -> merge when DB harness green; new T-076, T-077 from its minors.
- 2026-11-29 19:0x: Shared node_modules found nearly empty (vitest/typescript/eslint missing) before our builders installed; several worktree `npm ci` runs followed and T-073's builder force-killed other npm ci processes with a broad filter (incl. another session's migration-factory worktree). An install started 19:04:55 is restoring the shared folder; builders T-029, T-055, T-071, T-072, T-073 paused until it completes. builder.md now forbids npm ci over the junction or in the owner checkout.
- 2026-11-29: T-072 opened #334 (no local checks) -> ci.
- 2026-11-29: node_modules root cause: T-055's builder ran `git worktree remove --force` on a base worktree whose node_modules was a junction, emptying the shared install; it is being restored by robocopy from accountant-mc-polish (same lock hash). builder.md updated. T-055 retry 2 -> Fable.
