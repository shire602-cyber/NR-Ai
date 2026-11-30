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

- N-20 | T-067 migration 0169 (ai_gl_queue.claimed_at) needs an entry in migrations/meta/_journal.json; the builder's hand edit was denied by the permission check and AGENTS.md says never hand-edit it. Options: (a) owner allows the journal entry (builder adds it on commit fac790ac in C:/Users/arahm/muhasib-wt/T-067-stale-ai-gl-claims), (b) builder regenerates via `drizzle-kit generate --custom --name ai_gl_queue_claimed_at` and moves the SQL in, (c) owner adds it. Chief will not do it on the builder's behalf. The same answer is needed for T-099 (index on vat_returns.vat_group_id, wanted before release to main).
- N-19 | T-029 referrals: customers who paid before billing_documents existed (migration 0106) have no prior-invoice row, so they could still collect one referral credit at their next renewal. Accept, or also exclude companies whose subscription checkout completed before the referral? (default if no answer: accept, low exposure)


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

- af371987 | reviewer | ledger | T-122 Fable re-review #389 | 2026-11-30
- a6bd7888 | builder | ai | T-119 email intake mapping | 2026-11-30
- a1cbe5ff | builder | firm | T-125 partial A/R totals | 2026-11-30
- abf94c9a | builder | platform | T-130 scope guards | 2026-11-30
- ae107761 | builder | tax | T-111 tax RBAC gaps | 2026-11-30
- a861076a | builder | frontend | T-118 CSRF on raw fetches | 2026-11-30
- a5b9a308 | builder | reporting | T-121 sales by product discounts | 2026-11-30
- a19b4b10 | builder | platform | T-128 retry 1 (i18n ratchet) | 2026-11-30

## Backlog

- T-130 | in_progress (builder; high-risk -> Fable after) | P1 | platform | Unassigned firm_admin/platform admin reach company data through requirePermission-only routes (requirePermission passes isAdmin and NRA firm roles with no company check): audit.routes.ts:132-181 (audit-log read/verify/export, GET/PUT security/policy) and analytics.routes.ts:517-546 (GET /api/integrations/ecommerce[/transactions], companyId in query - needs a query-param variant of requireReportCompanyScope). Verify-first for consolidation.routes.ts:~157 (POST company-groups) and onboarding.routes.ts:~244,~286. Apply the T-113 scope guard (404). DB test per route: unassigned firm_admin + platform admin 404, member ok. High-risk (tenancy) -> Fable. From T-113 review.

- T-131 | ready (after T-130) | P2 | platform | (1) assertReportAccess (server/reporting/http.ts:14-18, ~14 call sites) and inline 403s (reports.routes.ts:252,362; report-delivery.routes.ts:153-438) answer 403 ACCESS_DENIED for bypass users (admin/NRA) on a foreign company: make it the same 404 as requireReportCompanyScope; update tests. (2) Add a guard/ratchet (scripts/run-guards.mjs) that fails on a company-scoped route gated by requirePermission alone (no hasCompanyAccess/requireReportCompanyScope/requireScopedCompanyPermission), baseline may only move down. (3) t113 test: assert firm_owner/assigned firm_admin have no company_users row so the firm-scope branch is proven. High-risk (tenancy) -> Fable.

- T-129 | ready | P3 | firm | Bulk close readiness follow-ups (Fable on #388, server/routes/firm-bulk.routes.ts:796-808): (1) no-TRN VAT group member skips the check; still run groupCoverageForPeriod and fail if a frozen group scope lists it with an unprepared return; (2) a group member's periods should use the representative's stagger (false block today); (3) return a not-applicable VAT state instead of vatPrepared true when no TRN / no period ends in the window, and show it in the UI; (4) workflow.service.ts:129 vatPeriods treats Annually as quarterly. DB tests in t115. High-risk (tax) -> Fable.

- T-128 | in_progress (retry 1: i18n ratchet on the static title list) | P2 | platform | Intermittent CI failure 'firm dashboard: no report-catalog or admin chunks' (/firm-assets/reportCatalog-*.js loaded on firm dashboard; tests/e2e/firm-tools-flow.mjs:404, einvoice-client-flow.mjs:427). Seen on #385 run 1, #386, #384 (twice, cleared after base merge). Find whether the firm entry statically/preloads reportCatalog (real bundle regression on some tips) or the check races a prefetch; fix the cause, not the assertion. files: client firm entry / vite config / the two flow scripts. done when: cause shown with evidence; firm-tools flow green; check, lint.

- T-125 | in_progress (builder; high-risk -> Fable after) | P2 | firm | Partial A/R totals: sumReceivables (server/services/firm/receivables.service.ts:51-60) skips null companies without a signal; return unknownCount/partial and show the overview (ClientPortfolio.tsx:469) and command-centre (FirmCommandCenter.tsx:523) tiles as partial. Carry null (shown as -) through shared.ts:199-200 (client stats, sort, filter), bookkeeper-dashboard.ts:300 (openAr; payment-collection-drag label), firm-command-center.service.ts:625/696. receivables.service.ts:24 rethrow non-NO_EXCHANGE_RATE errors. FirmHealth.tsx:241 nulls last both directions. Test overview total with one null client. High-risk (money/FX) -> Fable. From T-114 review.

- T-126 | ready (start after T-111 merges: RBAC policy area) | P1 | ai | Posting paths T-110 left open: (1) receipt upload POST companies/:id/receipts calls autoPostManualReceipt (receipts.routes.ts:588, receipt-autopilot.service.ts:453) with no ledger.post check - skip auto-post when uploader lacks ledger.post (receipt saved, queued); (2) runDueJournalTemplates (server/ledger/templates.ts:132) posts as createdBy with no role/membership check - skip and record a failed automation run when creator lacks ledger.post; (3) ReceiptAutopilot.tsx:60 disable controls without settings.company. Tests in tests/db. High-risk (RBAC, ledger) -> Fable. From T-110 review.

- T-127 | ready | P2 | tax | Corporate-tax lifecycle (server/services/corporate-tax/lifecycle.ts): (1) the generic /transition accepts to:"reviewed" from filed, skipping unfileCtReturn (provision not reversed, filing reference kept, no audited reason) - refuse to:reviewed unless status is computed; (2) case void updates status and calls reverseEntry outside one transaction - reverse first or wrap both in withLedgerTx. Files: lifecycle.ts, a tests/db test. High-risk (tax, ledger) -> Fable. From T-110 review.

- T-124 | ready (after T-122 merges) | P2 | ledger | From Fable on #389: (a) migration-factory/posting.ts ~:802-806 reversal blocker counts a 'payment_reversal' row of an own batch payment as foreign activity, so the batch can never be reversed; exclude reversal rows whose reference is an own payment id; (b) einvoice/context.ts ~:276-288 loadCashSalePayment needs the live-receipt predicate; (c) document payment_reversal rows in docs/api for GET payments (public API + invoices route) and consider a voided marker on the kept original; (d) consider moving A/R voids to always-insert like A/P. DB tests per item. | high-risk: yes | 2026-11-30

- T-122 | review (Fable re-review; #389 8/8 green, head 37824498) | P1 | ledger | From Fable on #387 (pre-existing): invoice payment reversal deletes the invoice_payments row (invoice-payment.service.ts ~:480); with the payment period locked the GL reversal is dated today while the row is gone, so A/R aging as-of between payment and void shows the invoice open while GL 1040 shows it settled. Mirror T-112: keep a dated negative/reversal row (or equivalent) so settlement ties to GL 1040 for every as-of; verify-first DB test locked + unlocked. files: server/services/invoice-payment.service.ts, server/reporting/settlement.ts if needed, tests/db. | high-risk: yes | 2026-11-30

- T-123 | ready | P3 | ledger | From Fable on #387: add DB cases to t112 for prepayment-application void and vendor-credit void (bill_credit_fx, no-journal now() fallback), asserting A/P aging + unapplied credits tie to GL 2010 as-of. files: tests/db/t112-bill-payment-void-asof.test.ts. done when: test:db green. | 2026-11-30

- T-110 | done (merged #386) | P1 | platform | RBAC posting gaps: (a) journal-templates missing from RESOURCES and rules, so viewer/employee can run/PATCH/DELETE/create templates that post to the GL (journal.routes.ts:912-1028, companyRolePolicy.ts:400-434); (b) POST ai/autopilot/process and PATCH ai/classifier-config lack ledger.post/settings rules (employee auto-posts receipts); (c) CT return transition to void (reverses accrual) and un-review lack ledger.post/tax.submit (corporate-tax.routes.ts:450-453). Add rules + RESOURCES; DB tests per route (403 for weak roles, 404 non-member, strong roles ok). | high-risk: yes | 2026-11-30

- T-111 | in_progress (builder; high-risk -> Fable after) | P1 | tax | RBAC: e-invoice cancel at ASP needs only documents.write (einvoice.routes.ts:736-771; add tax.submit rule), and VAT adjustments POST/DELETE (vat.routes.ts:909-934) need only documents.write (add tax.submit). DB tests: employee/bookkeeper 403, provider cancel not called; accountant ok. | high-risk: yes | 2026-11-30

- T-112 | done (#387 merged; Fable approved) | P1 | ledger | Bill payment void dates its bill_payments reversal row now() (bill-payment.service.ts:1248) while reverseBySource back-dates the GL reversal to the payment date when unlocked (kernel.ts:619-627): A/P aging as-of between payment and void stops tying to GL 2010. Date the row with the kernel's reversal date. Verify-first DB test (unlocked and locked). | high-risk: yes | 2026-11-30

- T-113 | done (merged #384) | P1 | reporting | Unassigned NR firm_admin/platform admin read any company's statements, executive summary, changes-in-equity, share pack, FAF and delivery artifacts: routes gated only by requirePermission(reports.read), which bypasses for firm roles (companyRolePolicy.ts:612-614,729); no hasCompanyAccess/assertReportAccess (reports.routes.ts:919,944,954,965,981; report-delivery.routes.ts:535,553). Add the scoped check (404); DB test unassigned firm_admin + non-member 404, assigned 200. | high-risk: yes (tenancy) | 2026-11-30

- T-114 | done (merged #385) | P1 | firm | /api/firm/health A/R sums full invoices.total of sent/partial invoices, ignoring payments, credit notes and FX (firm/health.ts:133-134, 207-211); /firm/overview already uses firmReceivablesAed. Use firmReceivablesAed; DB test ties health to overview (partial, credit-noted, USD). | high-risk: yes | 2026-11-30

- T-115 | done (merged #388) | P1 | firm | Bulk period-close readiness ignores the period: VAT check reads latest return of any period with no active filter (firm-bulk.routes.ts:743-750), trialBalanceOk = 'has any invoice ever' (:753-765), receipts/bank all-time. Scope to resolved period, active return for that period, ledgerBalanceCheckByCompany; DB test 'Q2 filed, Q3 missing' -> not ready. | high-risk: yes | 2026-11-30

- T-116 | done (merged #383) | P1 | frontend | Customer portal KPIs sum invoices across currencies under the first row's currency (CustomerPortal.tsx:469-471, 581-593). Show per-currency figures or withhold (null, never 0) when mixed; render test USD+AED. | 2026-11-30

- T-117 | ready (start after T-125 merges: same command-center files) | P2 | firm | Command-center client ranking sums paid invoice totals across currencies as revenue (firm-command-center.routes.ts:209-214). AED via fx.convert per company, null when rate missing; DB test with USD invoice. | high-risk: yes (FX) | 2026-11-30

- T-118 | in_progress (builder) | P2 | frontend | Raw cookie-session fetches without X-CSRF-Token get 403 and are swallowed: notifications read/read-all (useNotifications.ts:129-148), Receipts AI categorize (Receipts.tsx:1319). Use apiRequest/withCsrfHeader; unit tests assert header; optional guard. | 2026-11-30

- T-119 | in_progress (builder; high-risk -> Fable after) | P2 | ai | Email intake: client_email_sources unique only on (firm_id=staff user, sender); two staff can map one sender to two companies and matchSenderToCompany takes the first (email-intake.ts:74) -> mail lands in the wrong client. Refuse conflicting mapping (409) or mark ambiguous/unrouted. | high-risk: yes (tenancy) | 2026-11-30

- T-120 | ready | P2 | ai | Auto-reconcile loadCandidatePool loads every posted journal entry+line into Node (auto-reconcile.service.ts:229, storage/ledger.ts:367-390); violates 'never load all journal lines into Node'. Bound the candidate query in SQL (amount/date window, unmatched only). Test: result unchanged on fixture; query bounded. | high-risk: yes | 2026-11-30

- T-121 | in_progress (builder) | P2 | reporting | Sales by Product/Service ignores line/document discounts and net_amount (reports.routes.ts:410-411) and lists credit notes as separate [Credit] rows; overstates sales/VAT vs P&L. Use net_amount in fils, stored VAT, net credit notes. Test: discounted line + partial credit note ties to P&L. | after T-112 (same file) | 2026-11-30

- T-108 | done (merged #390) | P2 | frontend | Broken-path sweep (visitor persona, / and /en desktop) fails native-input: the homepage form renders visible native <select> (select#:r1:-software, select#:r1:-plan; run 46334549864). Replace with the design-system select used elsewhere on public pages (keyboard + RTL + en/ar labels kept), or confirm native selects are intended and update the sweep rule with a reason. files: homepage form under client/src/components/marketing/phase/home/. done when: SWEEP_PERSONAS=visitor sweep passes on / and /en, /ar; public-launch-surface; check, lint. | 2026-11-30

- T-107 | done (#382 merged) | P3 | platform | tests/migration-rehearsal.test.mjs captures the driver's stdout, so CI logs show only TAP pass/fail: print the driver output (per-file apply lines, replay and tracked-rerun timings) on success too, so a CI run can serve as per-migration rehearsal evidence. files: tests/migration-rehearsal.test.mjs. done when: CI DB-harness log shows the driver lines; check, lint. | 2026-11-30

- T-106 | done (#379 merged) | frontend | #370 after T-103: one 32px 'م Muhasib.ai' brand link per page is still flagged (was two), probably the footer brand (SiteFooter .phase-brand; T-103 scoped its rule to .phase-header). Find the flagged element with the e2e's exact measurement, give it a >=44px hit area on phones without visual change. files: client/src/components/marketing/phase/home/footer.css (or phase.css/unified.css). done when: probe shows 0 brand links under 44px on the 7 signed-out screens at phone sizes, en+ar; check, lint; CI green. | 2026-11-30

- T-104 | done (#377 merged) | platform | The boot gate's einvoice-infrastructure-flow failed on navigation-aborted /api/firm/command-center/* requests (net::ERR_ABORTED) on #376. Apply T-101's isIgnorableRequestFailure (tests/e2e/lib/request-failure.mjs) to the requestfailed handlers of the remaining flow scripts: books-pages, broken-path-sweep, customer-experience-pass, customer-launch-crawl, customer-links, einvoice-client, einvoice-infrastructure (not auth-portal or firm-tools: #370 owns them). HTTP 4xx/5xx reporting unchanged. done when: npm test request-failure, lint, prettier; CI green. | 2026-11-30

- T-105 | done (#378 merged) | platform | Boot-gate perf budget flakes on short endpoints (bills/aging p95 108-110 vs 101 on baseline 67; accounts 175 vs 152) on a CSS-only PR (#376), twice. Before failing, re-measure only the over-budget endpoints once and fail only if the re-measure is still over; do not raise the tolerance or baseline. files: scripts/perf-budget.mjs (+ a unit test of the decision helper). done when: unit test, npm run check, lint; CI boot gate green. | 2026-11-30

- T-103 | done (#376 merged) | frontend | Public header brand link ('م Muhasib.ai') is a 32px tap target on phone viewports (auth-portal e2e requires 44px) on login, forgot, reset, pricing and other signed-out screens, en and ar. Make the link's hit area >= 44px tall on phones (padding/min-block-size, logical props) without changing the visual size or header height. files: client/src/components/marketing/phase/SiteHeader*, phase.css. done when: auth-portal tap-target checks pass in CI (#370); public-launch-surface suite green; npm run check, lint. | 2026-11-30

- T-102 | done (#375 merged; also covers the Retry button node (1.35, inside the same role=alert) seen on #370) | frontend | Accessibility: firm-tools e2e on a production build (#370) finds axe color-contrast (serious) on the invoice list's failing-API state, desktop en+ar; find the element and fix with design tokens to 4.5:1 | invoice list page/error component, theme tokens, test | - | a11y |

- T-101 | done (#373 merged) | platform | Deflake the Arabic RTL polish crawl (added to CI by #351): it fails on request-failed net::ERR_ABORTED for in-flight API calls cut off by navigation (seen on #369: phone /invoices/:id/edit -> /api/companies/<id>/invoices, phone /client-portal/dashboard -> /api/client-portal/accounts). Ignore ERR_ABORTED (navigation/abort) in the request-failed check, keep real failures (4xx/5xx, connection refused); unit-test the classifier if it is a pure function | tests/e2e/arabic-rtl* and tests/e2e/lib | - | tests |

- T-100 | done (#374 merged) | tax | Bulk VAT queue follow-ups from Fable on #372: share one listVatClosures read per company+period between groupCoverageForPeriod and doubleFilingGroupOwners (about 1,000 reads at the 500-client cap today); comment the known limit that a conflicting member the caller may not see is skipped (tenancy); add no-false-positive asserts (doubleFiling false) to the Split test and for a group return without member authority; fix the groupExcluded footer copy (en/ar) now that a flagged representative counts there, or count double filings separately | server/services/firm/bulk.service.ts, server/routes/firm-bulk.routes.ts, BulkOperations.tsx, locales, tests/db/firm-bulk-vat-queue.test.ts | T-098 | tax, high-risk |

- T-099 | blocked (migration; same journal question as N-20) | ledger | Index vat_returns(vat_group_id) WHERE vat_group_id IS NOT NULL (CREATE INDEX IF NOT EXISTS, idempotent): after #371 the posting-lock candidate read filters on vat_group_id, which has no index, so every VAT-affecting posting seq-scans vat_returns once per group (from Fable on #371); land before release to main; with it: fix the vat-lock.ts residue comment (closed legacy amendments, not drafts) and assert vatReturnId in the ordinary-representative 409 test (tests/db/vat-group-rep-change.test.ts) | migrations, shared/schema | T-092 | migration, ledger, high-risk |

- T-098 | done (#372 merged) | tax | Bulk VAT queue contradictory double filing, from Fable on #364: a former member with its own closed return AND a group return (with authority) whose frozen scope lists it for the same period is counted standalone and also inside the representative's frozen figure; detect it (own closure + authorised group closure on the same day in listVatClosures), flag both rows with an issue code (en/ar), keep both out of totals until resolved; DB test; also from Fable round 3: put memberAuthority in the frozen-scope equality key (or check per return); also from Fable round 3: put memberAuthority in the frozen-scope equality key (or check per return) | server/services/firm/bulk.service.ts, server/routes/firm-bulk.routes.ts, tests/db/firm-bulk-vat-queue.test.ts | T-085 | tax, high-risk |

- T-097 | done (#366 merged) | tax | Evidence Center workpaper period, from Fable on #363: proof rows from an older workpaper show bare ISO dates; prefix with an en/ar 'Workpaper period' caption using formatDate (EvidenceCenter.tsx ~956), and add a 'Workpaper period' column to the workbook Proof sheet, PDF and bundle manifest built from center.proofDrilldowns (evidence-center.service.ts ~541, ~1993) | evidence-center.service.ts, EvidenceCenter.tsx, documentsEvidence locales, tests | T-089 | tax |

- T-096 | done (#365 merged) | platform | Deflake tests/unit/query-read-states.test.ts 'EmailIntake: reloads on request when the completeness import keeps failing' (toContain on undefined under load; failed #344 and #359) | tests/unit/query-read-states.test.ts | - | tests |

- T-094 | done (#361 merged) | frontend | RTL crawl (#351): /bank-accounts Arabic shows literal {format} (banking.imports.sourceImport not interpolated); /journal/:id validateDOMNesting (Badge div inside PageHeader p) | banking caller, PageHeader, JournalEntryDetail.tsx, tests | - | i18n |

- T-093 | done (#362 merged) | frontend | RTL crawl (#351): audit action company.einvoicing_appointment_scope has no label (English on /settings/security, /history, audit-trail report); /exchange-rates combined no-closing-rate + stale warning is server English (structured warning codes) | adminConsole/exchangeRates locales, ExchangeRates.tsx, fx/rates.ts (warning shape only), tests | - | i18n, FX (no rate logic) |

- T-092 | done (#371 merged) | tax | VAT group representative changed in place hides the old representative's past group returns: loadClosureCandidates (server/ledger/vat-lock.ts) reads returns only from the group's CURRENT representative_company_id, so attribution (and possibly the posting lock) stops seeing them; read group returns by vat_returns.vat_group_id instead, with a DB test for a rep change in place; check the posting-lock effect | server/ledger/vat-lock.ts, server/tax/vat-return-attribution.ts, tests/db | T-087 | tax, ledger lock, high-risk |

- T-090 | done (#369 merged) | tax | Generate-return-from-workpaper stores the workpaper's own Box 14 sum in vat_returns (computeWorkpaperReturn, firm-vat-workspace.service.ts ~1873/1889 -> box14PayableTax, box9NetTax) instead of computeVat201; workpaper Box 12/13 also omit the engine's Adj columns (box8TotalAdj/box11TotalAdj) and mirror import VAT into 13. Make the generated return take its boxes from computeVat201 for the period (workpaper stays a reconciliation view), or refuse generation while box14Difference != 0; label the engine figure 'this company only' for a VAT group representative; add a DB test for the 422->null path | server/services/firm-vat-workspace.service.ts, VatWorkpaperPanel/VatWorkspace, tests/db | T-086 | tax, high-risk |

- T-091 | done (#368 merged) | firm | Tenancy: firm-vat-workspace.routes.ts requireWorkpaperAccess (~:187, :197) returns 403 for a client outside the firm; AGENTS.md says another tenant's row is a 404, never a 403; switch to 404 and add a route-matrix/DB case | server/routes/firm-vat-workspace.routes.ts, tests/db | - | tenancy, high-risk |

- T-089 | done (#363 merged) | tax | Evidence Center follow-ups from Fable on #354: show the engine's issue code with the null VAT metric (en/ar copy per code, e.g. EMIRATE_MISSING, NO_EXCHANGE_RATE); relabel workbook rows to Total outputs (Box 8) / Total inputs (Box 11) and drop 'from approved rows'; select the workpaper for the VAT period (or label its period on proof rows); fix the engineBox14Fils doc comment (NO_EXCHANGE_RATE is a 422 -> null) | server/services/evidence-center.service.ts, locales, tests | T-083 | tax, high-risk |

- T-088 | done (#367 merged) | tax | vat-autopilot.service.ts recomputes box14PayableTax = box12 - box13 on its working boxes (two places, surfaced by the T-083 guard); take Box 14 from computeVat201 or justify and narrow; remove its KNOWN_FINDINGS entry | server/services/vat-autopilot.service.ts, tests | T-083 | tax, high-risk |

- T-087 | done (#360 merged) | tax | Bulk VAT queue group attribution from the filed return (from Fable on #355): run attributeDatesToReturns for every row (not only current members) and take the representative from the attributed return (extend the seam to expose the return's company id), also: attribute every return overlapping the period (middle gaps), VatStatusBadge "ready" label; so companies that left the group or became representative show 'filed by group' for covered past periods and are not summed into totals | server/tax/vat-return-attribution.ts, server/routes/firm-bulk.routes.ts, tests/db/firm-bulk-vat-queue.test.ts | T-080 | tax, high-risk |

- T-086 | done (#357 merged) | tax | Workpaper totals derive Box 14 outside the engine: calculateVatWorkpaperTotals (server/services/firm-vat-workspace.service.ts:271-353) sums approved rows in float AED and sets box14 = box12 - box13; reconcile with computeVat201 (show engine Box 14 next to the workpaper sum, flag differences) and move to integer fils; remove its KNOWN_FINDINGS entry | firm-vat-workspace.service.ts, tests | T-083 | tax, high-risk |

- T-085 | done (#364 merged) | tax | Count a VAT group's return once in the bulk VAT queue totals: compute the representative's row with computeVat201 includeGroup:true and include it in payable/refund totals (members stay filed-by-group, never counted); also from Fable on #360: a partially covered period for a former member (some months group, rest own) sums the full standalone figure - count it as partial/excluded; and cut the per-row attribution cost (call listVatClosures once per row and walk in memory; ~2,000 extra queries at the 500-client cap); today all group rows are left out of totals (from #355) | server/services/firm/bulk.service.ts, shared/vat-queue-totals.ts, tests/db/firm-bulk-vat-queue.test.ts | T-080 | tax, high-risk |

- T-084 | ready (needs PM/chief decision first) | ledger | From Fable on #350: DELETE /api/journal/:id refuses every draft younger than 5 years (retention guard, journal.routes.ts ~681), so Journal.tsx:352 can never delete a fresh draft; decide whether drafts (no ledger effect) are exempt from retention and confirm how the UI discards AI drafts (AI queue reject -> discardQueueDraft already unmatches); DB test | server/routes/journal.routes.ts, retention service, client/src/pages/Journal.tsx, tests/db | T-079 | ledger, high-risk |

- T-083 | done (#354 merged) | tax | VAT figures outside the engine, from the T-060 guard: evidence-center.service.ts ~1313 vatNetPayable/refundExposure fall back to output-minus-input when box14PayableTax is absent (show null/'-' instead, never derive); dashboard-stats.service.ts netPayable = output - input from VAT account balances and cashflow-forecast vatNet: decide engine (computeVat201 for the open period) vs labelled 'ledger VAT balance'; then drop the KNOWN_FINDINGS / allowlist entries in tests/unit/vat-single-source-guard.test.ts | server/services/evidence-center.service.ts, dashboard-stats.service.ts, cashflow-forecast.service.ts, tests | T-060 | tax, high-risk |

- T-082 | done (#352 merged) | frontend | Cross-tab-safe session refresh: refresh rotation has reuse detection and no grace window, and client/src/lib/auth.ts refreshInFlight is per tab, so two tabs refreshing together revoke the session (false token_reuse_detected). Add navigator.locks 'auth-refresh' + probe /api/auth/me before POST /refresh (or a short server grace window for the just-replaced token); then let useNotifications refresh after a connect_error so sockets survive the 24h expiry | client/src/lib/auth.ts, client/src/hooks/useNotifications.ts, server/routes/auth.routes.ts (if grace window), tests | T-078 | auth, high-risk |

- T-081 | done (#353 merged) | platform | One membership rule: txCompanyRole in approval-rules.service.ts (from #339) duplicates storage.getUserRole (server/storage/companies.ts:148, the RBAC choke point); give getUserRole/getCompanyRole an optional tx and call it, delete the copy; add a DB denial case under DB_POOL_MAX=1 (SAME_ACTOR_APPROVAL with two members, APPROVAL_RULE_DENIED for a short role) | server/services/approval-rules.service.ts, server/storage/companies.ts, server/storage/types.ts, tests/db | T-077 | RBAC, high-risk |

- T-080 | done (#355 merged) | tax | Bulk VAT queue follow-ups from Fable on #344: VAT group member rows show 'not started' although the group return is filed on the representative - show the representative's status for that period or a 'filed by group' state; fix the intra-group test comment (or set customer TRN to member B); count a failed member under leftOut too | server/routes/firm-bulk.routes.ts, shared/vat-queue-totals.ts, BulkOperations.tsx, tests/db/firm-bulk-vat-queue.test.ts | T-068 | tax, high-risk |

- T-079 | done (#350 merged) | ledger | DELETE /api/journal/:id on a bank-linked pending AI draft nulls the match FK but leaves the bank_transaction_matches row pending (applyMatch then 409 MATCH_PENDING_REVIEW until unmatched on Banking): have the draft-delete route unmatch via bank-reconciliation unmatchTransaction, or refuse with a clear code; DB test | server/routes/journal.routes.ts (~685), tests/db | T-070 | ledger, bank seam, high-risk |

- T-078 | done (#345 merged) | platform | Socket hardening follow-ups from #336: foreign-Origin DB test (CSWSH, SameSite=None), try/catch around cookie decode in io.use, use resolveAllowedOrigins, disconnectSockets on logout/revoke/tokenVersion bump + timer at exp | depends_on T-071 | files server/services/socket.service.ts, server/routes/auth*, tests/db/socket-auth.test.ts | high-risk (auth) |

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
- T-005 | done (#311 merged) | P2 | Basis captions for snapshot and proxy reports | reportCatalog.ts, reports tabs, ar-catalog overlay | -
- rejected: "Verify Reporting launch gates" (main CI already runs them, all green).
- note for next audit: proforma PDF, CSV links on report screens, customer credit balances on A/R ageing.

### firm

- T-028 | done (#292 merged) | P0 | Capture referral code at signup and record the referral | signup handler, referrals routes/storage, register page, tests/db | -
- T-029 | done (#331 merged) | P0 | Harden referral track-signup (crypto codes, idempotent per code+email, rate limit) | referrals.routes.ts, storage/engagement.ts, tests/db | T-028
- T-030 | done (#295 merged) | P0 | Public enquiry form on the marketing site | marketing Forms/EnquiryForm, en/ar marketing catalogs, tests/unit | -
- T-031 | done (#310 merged) | P1 | NR admin prospects and tasks screen over /api/internal/growth | client/src/pages/admin, adminConsole en/ar, tests/unit | T-030
- T-050 | done (#348 merged) | P2 | Find growth prospects by contact email or ENQ reference (q in listProspects matches ENQ prefix via inbound_form touch id and growth_prospect_contacts.email_normalized; no email in list response) | server/services/growth/prospects.ts, shared/enquiry-reference.ts, tests/db/growth-prospects-search.test.ts | T-031 | tenancy
- T-051 | done (#319 merged) | P1 | Cost Center profitability period filter (server already takes from/to; client passes none) | client/src/pages/CostCenters.tsx, locale, tests | - | -
- T-052 | done (#318 merged) | P2 | AI handlers return 404 (not 403 COMPANY_ACCESS_DENIED) for another tenant company id in body: forecast-classifier.ts autopilot + classifier-config, assistant.ts /api/ask | server/routes/ai/*.ts, tests | T-027 | tenancy, high-risk
- T-053 | done (#356 merged) | P2 | Basis caption on /exchange-rates for fx-gains-losses via ReportBasisCaption | client/src/pages/ExchangeRates.tsx, test | T-005 | -
- T-054 | done (#315 merged 13:57Z by the repo account before CI finished) | P2 | consolidated-statements dataBasis snapshot_proxy -> ledger (reads server/reporting P&L and BS) + report-page-split pin | reportCatalog.ts, tests/unit/report-page-split.test.ts | - | -
- T-055 | done (#328 merged) | P2 | Consolidated statements client fallback (no company group) sums entity base-currency figures with no FX; convert via the server FX path or refuse mixed currencies instead of only flagging "FX review" | client/src/pages/reports/model/reportDocuments.ts (~L400), tests/unit | T-054 | FX, high-risk
- T-056 | done (#330 merged) | P2 | ai-gl.routes.ts returns 403 COMPANY_ACCESS_DENIED at lines ~46,103,132,170,201,245; return 404 COMPANY_NOT_FOUND like server/routes/ai/ | server/routes/ai-gl.routes.ts, tests | T-048, T-049 | tenancy, high-risk
- T-057 | done (no change: exportToExcel already localises the sheet via localizeExportSheets/export-ar.ts; covered by report-export-language all-sheets test; there is no Period row) | P3 | Cost-centre Excel export sheet is English-only (sheet name, headers, TOTAL, Period row); localise via existing keys | client/src/lib/export.ts, tests | T-051 | -
- T-058 | done (#325 merged) | P0 | Firm bulk VAT queue (/api/firm/bulk/vat-queue) sums invoice/receipt header VAT with max(0); compute from computeVat201 box 14 signed, refunds negative | server/routes/firm-bulk.routes.ts, BulkOperations.tsx, tests/db/firm-bulk-vat-queue.test.ts | - | tax, high-risk
- T-068 | done (#344 merged) | P2 | Bulk VAT queue uses calendar quarters: resolve each company's VAT period (currentVatPeriodForCompany, firm-clients.service.ts:415) when period omitted, return per-row from/to, mark VAT-group members; also from Fable on #325: compute totalSales from vat.boxesFils and convert once with filsToAed; move the row mapper into bulk.service.ts with the engine injectable and test the null/VAT_COMPUTE_FAILED path; add a reverse-charge purchase to the fixture | server/routes/firm-bulk.routes.ts, server/services/firm/bulk.service.ts, BulkOperations.tsx, tests/db/firm-bulk-vat-queue.test.ts, docs/api/firm-bulk.md | T-058 | tax, high-risk
- T-069 | done (#327 merged) | P1 | Compliance dashboard: vatDue (~line 136) and ctDue (~224) must also exclude status === "dismissed", or kept 'not applicable' rows lower the audit-readiness score from 1 Jan (round-3 must-fix on #284, review 6102172959; #304 did not include it) | server/routes/compliance-dashboard.routes.ts, tests | - | tax
- T-070 | done (#343 merged) | P2 | AI GL adopt follow-ups from Fable on #326: entryHasAccount must compare the item side only (non-bank debit>0; bank-linked exclude the bank GL line); after createJournalEntryForQueueItem refuse a non-live (reversed) entry, or key from the latest non-live entry as :replaces:<id>, so a reversed/unmatched entry cannot be replayed or loop on IDEMPOTENCY_KEY_REUSED; reject UPDATE sets journal_entry_id NULL and restore the test assert; add bank-linked failed-corrected and failed-accepted cases | server/services/autonomous-gl.service.ts, tests/db/ai-gl-posting-guards.test.ts | T-066 | ledger, high-risk
- T-071 | done (#336 merged) | P1 | Sockets: cookie sessions never connect (socket.service.ts:55-72 reads only auth.token/Authorization; client sends cookie), and the socket check skips type=access, blacklist, tokenVersion, isSessionActive so a refresh/old token can read user:<id> notifications | server/services/socket.service.ts, server/middleware/auth.ts helper, tests/db/socket-auth.test.ts | - | auth, high-risk
- T-072 | done (#334 merged) | P1 | Email provider status: log error at production boot when no Resend/SMTP; add emailProvider and blocked_no_provider count to authenticated /health detail | server/index.ts, server/routes/admin-health.routes.ts, tests/unit/admin-health-email.test.ts | - | platform
- T-073 | done (#335 merged) | P1 | Onboarding never asks the VAT stagger: vatPeriodStartMonth defaults to 1 (shared/schema/companies.ts:117), so Feb/Mar-stagger filers get January-aligned VAT periods (VATFiling defaultVatPeriod, compliance calendar); add the Select from CompanySettings.tsx:1000-1025 with existing keys | client/src/pages/onboarding/CustomerOnboarding.tsx, tests/unit | - | i18n, tax correctness
- T-074 | done (#342 merged) | P2 | PWA: push icon paths 404 (push-notification.service.ts:77-78, sw.js:122-123 use /icons/*; only /icon-192.png exists), action titles English-only, sw.js has no message handler (CLEAR_CACHE ignored, logout never clears cache), offline.html unused (offline fallback shows manifest JSON); bump CACHE_NAME | client/public/sw.js, server/services/push-notification.service.ts, tests/unit/service-worker-behaviour.test.ts | - | i18n
- T-075 | done (#380 merged) | P2 | Wire e2e:customer-links, e2e:sweep, e2e:books-pages, e2e:einvoice-client, e2e:dialog-retry into the CI e2e job (scripts exist, CI never runs them); fix real client-only failures or document a skip with reason | .github/workflows/ci.yml, package.json, docs/testing-runtime.md | T-016, T-017 | -
- T-076 | done (#341 merged) | P2 | 0167 follow-ups from Fable on #333: audit-purchase-vat PATCH test no longer reaches the service check INVALID_BILL_QUANTITY (add quantity 100000000 on a changed line -> 400 INVALID_BILL_QUANTITY); template fixture yields VAT 0.00 so it no longer proves recorded VAT is kept (use unit_price 100000 x 0.00004 -> amount 4.00, VAT 0.20); INVALID_BILL_QUANTITY copy in en/ar serverErrors.json still says two decimal places (now four) | tests/db/audit-purchase-vat.test.ts, client/src/locales/{en,ar}/serverErrors.json | T-065 | i18n
- T-077 | done (#339 merged) | P2 | Debit-note create (server/services/bill-payment.service.ts:1533, :1589) accepts tx but reads the bill via pool.query and calls resolveVendor without tx: second connection inside a transaction (pool starvation under load on real Postgres, PGlite deadlock, cannot see own writes); pass tx / ledgerQueryable(tx) through | server/services/bill-payment.service.ts, tests/db | - | ledger, high-risk
- T-059 | done (#332 merged) | P0 | Command-center batch VAT (/batch/vat-calculate) sums paid invoices by createdAt quarter with floor 0; use computeVat201 boxes 12/13/14 for the company VAT period | server/routes/firm-command-center.routes.ts, tests/db/firm-command-center-batch-vat.test.ts | T-058 | tax, high-risk
- T-060 | done (#347 merged) | P1 | Guard test: no VAT sums outside server/tax feed a payable/vat figure (allowlist firm-value-ops, bookkeeper-dashboard) | tests/unit/vat-single-source-guard.test.ts | T-058, T-059 | tax
- T-061 | done (#324 merged into integration; release to main still gated on N-14) | P0 | Fail production boot when FRONTEND_URL or Redis is missing (blank app / first-use throttle crash otherwise; /health/live checks neither) | server/config/env.ts, tests/unit/env.test.ts, ci.yml boot-gate env | - | -
- T-062 | done (#346 merged) | P1 | Run CI on pushes to the integration branch (on.push.branches lacks claude/eloquent-maxwell-kjxxjc, so merged state is never tested) | .github/workflows/ci.yml | T-061, T-015 (same file) | -
- T-063 | done (#322 merged) | P1 | Document TOKEN_ENCRYPTION_KEY, STORAGE_STRICT, AUTH_PUBLIC_URL, TURNSTILE_*, COMMIT_SHA in .env.example; mark FRONTEND_URL and Redis required in production | .env.example | - | -
- T-064 | done (#329 merged) | P1 | Runbook fixes: /api/version is in server/app.ts and reads VERCEL_ first; missing FRONTEND_URL/Redis now stops boot; add /health/ready to post-deploy checks | docs/release/DEPLOY-RUNBOOK.md | T-061 | -
- T-065 | done (#333 merged ed2ad957) | P0 | Integration DB harness red after #203 (0167): migrations.test header tag, audit-purchase-vat x2 (bill qty precision), einvoice-inbound qty archive, plus W1A-01 PO create 500 | PO create path | - | ledger, high-risk
- T-066 | done (#326 merged) | P1 | Fix-forward #320: findQueueEntryId also looks up bank_transaction_matches.idempotency_key ai-gl:<item>; bank-linked failure-injection tests | autonomous-gl.service.ts, tests/db/ai-gl-posting-guards.test.ts | T-049 | ledger, high-risk
- T-067 | blocked (N-20: journal entry for 0169 needs owner; work on local commit fac790ac, not pushed) | P2 | Recover stale AI GL processing claims: nullable claimed_at (migration), sweeper resolves via findQueueEntryId, never creates/posts; runbook manual reset SQL meanwhile | migrations, autonomous-gl.service.ts, job registry, tests/db | T-066 | ledger, migration, high-risk
- T-032 | done (#349 merged) | P1 | Founder growth dashboard over the C4 API | client/src/pages/admin, adminConsole en/ar, tests/unit | T-031
- T-033 | done (#300 merged) | P1 | Register the prospect retry job with a batch cap and overlap guard | growth/prospect-sync.ts, job registry, tests/db | -
- T-034 | done (#303 merged) | P1 | Operator send cap (default 0) on the growth dispatch gate | growth/task-dispatch.ts, validators, tests/unit | -
- T-042 | done (#309 merged) | P2 | Enquiry form: render Turnstile and send captchaToken when TURNSTILE_SECRET_KEY is set (verifyCaptcha fails closed) | EnquiryForm.tsx, enquiry-submit.ts, tests/unit | T-030
- T-043 | done (#308 merged) | P2 | Check /en/contact and /ar/contact layout: EnquiryForm is a third child of the two-column phase-split grid | LaunchPages.tsx | T-030
- T-046 | done (#359 merged) | P2 | Referral follow-ups from Fable on #292: referral row and counter bump in one transaction; cap referrer notifications per code per day; carry referralCode through OAuth sign-up | referral-signup.ts, RegisterForm/OAuth flow, tests | T-028
- T-035 | blocked: premises false (no demo marker exists, classification is manual by design per GROWTH-RELEASE-LEDGER; entity_lost already emitted on Stripe subscription deleted; other loss paths have no emit point) -> owner N-13 | P2 | Auto-classify demo companies; emit entity_lost on loss paths | growth/activation-ledger.ts, activation-timeline.ts, tests/db | - | high-risk (money)

### ai

- T-023 | done (#264 merged) | P1 | Finish #264: flag Net Total receipts that have a Change line (one-function fix + 4 corpus rows) | receipt-tender.ts or receipt-ocr-parser.ts, corpus.json, tests/unit | - | loop2/receipt-net-total-corpus | #264
- T-024 | done (#313 merged) | P2 | Flag tender above Net Total on zero-VAT receipts; guard the 21 x VAT split-tender rule | receipt-tender.ts, receipt-ocr-parser.ts, corpus.json | T-023
- T-025 | done (#299 merged) | P1 | Extend the AI degradation test to every AI route (no 500 without a key) | tests/integration/ai-degradation.test.mjs | -
- T-026 | done (#301 merged) | P1 | DB test for autonomous GL posting guard rails (confidence, period lock, tenancy, idempotent) | tests/db/ai-gl-posting-guards.test.ts | - | high-risk
- T-041 | done (#307 merged) | P2 | Receipt Change-line follow-ups from T-023 review: unreadable Change amount falls back to raw tenders (false-positive path); reword the parser review note that says "and no Change line is printed" | receipt-tender.ts, receipt-ocr-parser.ts, corpus.json | T-023
- T-048 | done (#317 merged) | P1 | Return 404 for another tenant AI GL queue item (QUEUE_ITEM_NOT_FOUND only; other codes stay 400); update the 400 pin in tests/db/step1-r2-ai-gl-feedback-codes.test.ts and tighten the T-026 test | server/routes/ai-gl.routes.ts, two tests/db files | T-026 | tenancy, high-risk
- T-049 | done-with-followups (#320 merged outside the loop before Fable re-check; Fable changes_needed: bank-linked adopt gap -> T-066; stale processing -> T-067) | P1 | AI GL queue can post one item twice: idempotency key is per (item, mode, account), autopilot UPDATE has no status condition, correct/reject ignore an already-posted draft. Claim the row (conditional UPDATE ... WHERE status = pending_review RETURNING, or SELECT FOR UPDATE inside withLedgerTx), one key per item, refuse or reverseEntry when the linked entry is already posted; add accept-vs-autopilot race, soft-lock autopilot and bank-linked item tests | server/services/autonomous-gl.service.ts, tests/db/ai-gl-posting-guards.test.ts | T-026 | ledger, tenancy, high-risk
- T-027 | done (#312 merged; its DB harness red came from #203 -> T-065) | P2 | aiLimiter and strictBody on the remaining AI routes | ai.routes.ts, ai/bodies.ts, ai/forecast-classifier.ts, ai/assistant.ts, route-module-split test | -

### frontend

- T-014 | done (#294 merged) | P0 | Run the Arabic runtime and public crawls in CI | ci.yml, docs/testing-runtime.md, locale catalogs | - | fix: public crawl fails only on /pricing (bareMarketingRedirect sends it to /en, ltr); in tests/e2e/arabic-runtime-crawl.mjs PUBLIC_ONLY crawl /ar/pricing instead (do not edit launch-routes.mjs, broken-path-sweep shares it); runtime step already green
- T-015 | done (#316 merged outside the loop before CI) | P1 | npm scripts and CI steps for the axe a11y crawl (+ fixes) | package.json, ci.yml, tests/e2e/a11y-crawl.mjs, client/src | T-014
- T-016 | done (#351 merged) | P1 | Wire the RTL-polish and expired-trial e2e scripts into CI | package.json, ci.yml, two e2e scripts | T-015
- T-017 | done (#370 merged) | P1 | Wire auth-portal and firm-tools e2e into CI | ci.yml, package.json | T-016

### platform

- T-018 | done (#290 merged) | P1 | Refresh the deploy runbook and AGENTS.md to the real migration head (0166 on integration) | DEPLOY-RUNBOOK.md, AGENTS.md | - | agent/T-018-runbook-migration-head | #290 | chief reviewed the docs diff: accept
- T-036 | done (#381 merged; CI whole-journal rehearsal through 0168 recorded; owner snapshot rehearsal still required) | P1 | Rerun the migration rehearsal through the head and record it (stop if no Postgres/Docker) | docs/release/rehearsal, MIGRATION-REHEARSAL.md | T-018 | migration
- T-037 | done (#314 merged) | P2 | Unit guard: runbook migration range equals the journal head | tests/unit, DEPLOY-RUNBOOK.md | T-018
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
- 2026-11-29: #333 CI red on two jobs -> T-065 builder diagnosing. #328 needs one fix commit (indent-parsing test). T-029 retry pushed -> Fable. T-073 opened #335 -> ci. T-071 opened #336 -> Fable.
- 2026-11-29: Fable #331 retry 1 changes_needed (cross-claim payout by existing customers) -> retry 2 dispatched. Fable approved #336 -> ci; T-078 created for minors.
- 2026-11-29: #333 diagnosis: DB tests all green; rehearsal step failed on 0167 scale change (fixed d495becc); coverage job hit a radix toast flake. Worktree cleanup list written to reports/worktrees-cleanup.md for the owner.
- 2026-11-29: T-055 fix commit chief-reviewed -> ci. T-029 retry 2 -> Fable. Told the A-Cube session the base red is 0167, fixed by #333.
- 2026-11-29: Fable #331 retry 2 changes_needed (NULL-first ordering, whole-table test counts) -> one extra fix commit; N-19 opened.
- 2026-11-29: T-029 cbd13817 chief-reviewed -> ci. Owner approved removing the 174 merged, unchanged worktrees; guarded script running.
- 2026-11-29: #333 rehearsal fix 2 (1dcc1427) in CI. #331 CI: referral tests green, only base 0167 failures + EmailIntake flake (query-read-states.test.ts, also seen on #314).
- 2026-11-29: merged #333 (T-065): integration DB harness fixed (0167 tests, header, rehearsal x2). Updated 14 waiting PRs from base via gh pr update-branch; merge each when 6/6 green. Told growth session (#338).
- 2026-11-29: Worktree cleanup (owner approved): 120 of 174 merged clean worktrees removed, 54 skipped as touched <3h; shared install intact. T-076 opened #341 -> ci.
- 2026-11-29: merged #325 (T-058), #326 (T-066), #327 (T-069), #330 (T-056), all 6/6 green after the base fix. Dispatched T-068 and T-070.
- 2026-11-29: T-070 opened #343 -> Fable.
- 2026-11-29: Fable #343 changes_needed (unmatched draft key reuse; builder's own T-070 test fails) -> retry 1.
- 2026-11-29: T-068 opened #344 -> Fable.
- 2026-11-29: Fable #344 changes_needed -> T-068 retry 1 with chief decisions (exclude group members from totals, keep last-ended period, per-period status).
- 2026-11-29: merged #328 (T-055), #331 (T-029), #334 (T-072), #335 (T-073), #336 (T-071). Fixes dispatched for #332, #310, #324, #339.
- 2026-11-29: Fable approved #343 (T-070) retry 1 -> ci; follow-up T-079 (journal draft delete leaves pending bank match).
- 2026-11-29: #332 regex and #310 bundle baseline fixes pushed.
- 2026-11-29: merged #341 (T-076), #342 (T-074). #343 needs error copy. Fable #345 changes_needed -> T-078 retry 1. Machine CPU at 100%: local tsc unusable, leave to CI.
- 2026-11-29: T-068 retry 1 -> Fable. Bill approve uses pool inside withLedgerTx (approval-rules companyMemberCount) - passed to T-077 builder as the likely #339 cause.
- 2026-11-29: Fable approved #344 retry 1 -> ci; follow-up T-080 (group member status).
- 2026-11-29: T-077: confirmed bill-approve pool-in-tx (approval-rules) as the #339 cause; fixed in #339 -> Fable delta review.
- 2026-11-29: Fable #345 retry 1 changes_needed (reconnect after expiry has no cookie; handshake-time disconnect skipped) -> retry 2.
- 2026-11-29: Fable approved #339 approval-rules delta -> ci; follow-up T-081 (single membership rule + denial test).
- 2026-11-29: Fable #345 retry 2 changes_needed (all tabs refresh at once -> reuse detection logs user out) -> final commit = option b; T-082 created for cross-tab refresh.
- 2026-11-29: merged #324 (T-061), #310 (T-031), #332 (T-059), #329 (T-064). T-062, T-050, T-060, T-032 unblocked.
- 2026-11-29: Dispatched T-062, T-060, T-050 (CPU-heavy machine: kept to 3).
- 2026-11-29: T-060 opened #347 (VAT single-source guard) -> ci; follow-up T-083 for the evidence-center fallback and dashboard/cashflow net VAT.
- 2026-11-29: T-050 opened #348 -> chief reviewed -> ci.
- 2026-11-29: Dispatched T-079, T-032, T-057, T-053. Held: T-082 until #345 merges (useNotifications), T-081 until #339 (approval-rules), T-083 until #347 (guard test), T-016 until #346 (ci.yml). #344 unit job failed only on the EmailIntake flake; rerun.
- 2026-11-29: T-057 closed with no change (premise false). T-053 back to ready, waits for #311 (T-005).
- 2026-11-29: T-032 opened #349 -> chief reviewed -> ci. Gap noted: no period-windowed enquiry endpoint (not built).
- 2026-11-29: T-079 opened #350 -> Fable.
- 2026-11-29: Fable approved #350; one fix commit sent to builder (confirm race). New T-084 (draft retention reachability).
- 2026-11-29: T-079 fix commit 025f1acf reviewed -> ci.
- 2026-11-29: Merged #339 #343 #344 #345 #346 #347 #348 #350 (all 6/6). #311 updated with base (old red run predates #333). #349 red on API coverage -> fix. Dispatched T-081 T-082 T-083 T-080 T-016 (6 builders).
- 2026-11-29: T-032 fix e8677e5b pushed -> ci.
- 2026-11-29: T-082 opened #352 -> Fable.
- 2026-11-29: Fable approved #352; one fix commit sent (timeouts under the lock, catch).
- 2026-11-29: T-081 opened #353 -> Fable (user_type NOT NULL, so no semantic change).
- 2026-11-29: T-083 opened #354 -> Fable.
- 2026-11-29: T-082 fix eea6cf62 reviewed -> ci. Fable approved #353 -> ci.
- 2026-11-29: T-080 opened #355 -> Fable. New T-085 (count group return once).
- 2026-11-29: Fable changes_needed on #354 (workpaper box14 is not engine; cashflow attributes ledger balance to draft return) -> retry 1. New T-086.
- 2026-11-29: Fable changes_needed on #355 (today's membership vs frozen scope; stagger; MFA bypass) -> retry 1.
- 2026-11-29: T-080 retry 1 pushed -> Fable re-review.
- 2026-11-29: Fable changes_needed on #355 retry 1 (raw status vs amended) -> retry 2 (last). New T-087.
- 2026-11-29: T-083 retry 1 pushed -> Fable re-review. New T-088 (vat-autopilot box14).
- 2026-11-29: Fable changes_needed on #354 retry 1 (calendar quarter vs stagger; workpaper siblings) -> retry 2 (last).
- 2026-11-29: T-080 retry 2 pushed -> Fable final review.
- 2026-11-29: Fable approved #355 (retry 2) -> ci; minors folded into T-087.
- 2026-11-29: T-083 retry 2 pushed -> Fable final review.
- 2026-11-29: Fable approved #354 (retry 2) -> ci. New T-089 (evidence-center follow-ups).
- 2026-11-29: Merged #311 (T-005) and #353 (T-081). #349 bundle budget and #352 query-client-abort test sent back as CI fixes. Dispatched T-053, T-086. Held T-088 (guard file), T-085/T-087 (#355 files), T-089 (#354 files).
- 2026-11-29: T-082 CI fix 2afc0749 -> ci.
- 2026-11-29: T-053 opened #356 -> chief reviewed -> ci.
- 2026-11-29: T-032 lazy-load fix 941b1297 -> ci.
- 2026-11-29: T-086 opened #357 -> Fable.
- 2026-11-29: Fable approved #357 -> ci. New T-090 (generated return uses workpaper Box 14), T-091 (firm workpaper 403 -> 404).
- 2026-11-29: Merged #349 #352 #355 #356. #354 CI red (route test mock, golden file) -> CI fix sent.
- 2026-11-29: Dispatched T-087, T-046, T-067. Held T-085 (after T-087), T-090/T-091 (after #357), T-089 (after #354), T-088 (after T-086), T-017 (after T-016).
- 2026-11-29: T-083 CI fixes e5e8489f -> ci (golden diff verified: key rename only).
- 2026-11-29: T-067 blocked: builder's _journal.json edit denied by the permission check; chief declined to do it instead -> N-20.
- 2026-11-29: T-046 opened #359 -> Fable (auth/OAuth).
- 2026-11-29: T-087 opened #360 -> Fable. New T-092 (rep change in place).
- 2026-11-29: Fable approved #359; one fix commit sent.
- 2026-11-29: Fable approved #360; one fix commit sent; perf and partial-period totals folded into T-085.
- 2026-11-29: T-046 fix 660cd609 -> ci.
- 2026-11-29: T-087 fix 112626bd -> ci.
- 2026-11-30: Merged #354 (T-083). #359 unit job hit the EmailIntake flake again -> rerun + T-096. T-016 #351: trial e2e green, RTL crawl red on app bugs -> T-093, T-094. Dispatched #357 merge-order step, T-089, T-093, T-094, T-096. Held T-017 (after #351), T-090/T-091/T-088 (after #357), T-085/T-092 (after #360).
- 2026-11-30: T-094 PR #361 reviewed (bank import label formatMessage, PageHeader node description in div); merge when green.
- 2026-11-30: #357 base merged and guard moved to ALLOWED (76fe9ad2); merge when green.
- 2026-11-30: T-093 PR #362 reviewed; merge when green; then update-branch #351.
- 2026-11-30: Merged #360 (T-087). Dispatched T-085; T-092 held until T-085 merges (attribution file).
- 2026-11-30: T-089 PR #363 opened; Fable review started.
- 2026-11-30: Fable changes_needed on #363 (period rollover hides the workpaper being filed); sent back as fix 1.
- 2026-11-30: Merged #359 (T-046). T-089 fix 0395e034 back with Fable for re-review.
- 2026-11-30: Fable approved #363 fix; minors -> T-097.
- 2026-11-30: T-085 PR #364 opened; Fable review started.
- 2026-11-30: T-096 PR #365 reviewed (lazy import race + 5s timeout under load); merge when green.
- 2026-11-30: Fable changes_needed on #364 (closed-period scope mismatch when membership changes); sent back as fix 1.
- 2026-11-30: Merged #361 (T-094) and #362 (T-093); updated #351 onto the new base.
- 2026-11-30: T-085 fix cbf8e296 back with Fable for re-review.
- 2026-11-30: Fable changes_needed on #364 round 2 (frozen scope bypasses member-authority gate); sent back as fix 2 (last). Double-filing case -> T-098.
- 2026-11-30: Merged #357 (T-086) and #363 (T-089). Fable approved #364 (T-085) round 2. #351 down to one /bank-accounts English line. Dispatched T-090, T-091, T-088, T-097 and the #351 fix.
- 2026-11-30: T-097 PR #366 reviewed (caption + Proof Index column + manifest field); merge when green.
- 2026-11-30: T-088 PR #367 reviewed: dead box14 recompute deleted (git grep: no callers); guard KNOWN_FINDINGS now empty; merge when green.
- 2026-11-30: Merged #365 (T-096).
- 2026-11-30: T-091 PR #368 opened; Fable review started.
- 2026-11-30: T-090 PR #369 opened; Fable review started.
- 2026-11-30: Merged #351 (T-016: RTL polish + expired-trial e2e in CI; last fix mapped unknown import format ids to CSV). Dispatched T-017.
- 2026-11-30: Fable changes_needed on #368 (unassigned own-firm staff must stay 403); sent back as fix 1.
- 2026-11-30: Fable changes_needed on #369 (workpaper path skips validateReturnPeriod: misaligned/future periods become engine-stamped returns); sent back as fix 1.
- 2026-11-30: Merged #364 (T-085). Fable approved #368 (T-091); one-line test verb fix (POST->PATCH status) before merge. Dispatched T-092 and T-098.
- 2026-11-30: T-091 verb fix ed7c571e (PATCH status) reviewed; merge when green.
- 2026-11-30: T-090 fix 22f1c931 back with Fable for re-review.
- 2026-11-30: Fable approved #369 (T-090) fix 1; merge on green real-Postgres job.
- 2026-11-30: T-017 PR #370: run 1 portal step failed on a stale seed (fixed); builder continuing until CI result.
- 2026-11-30: T-017 builder handed back twice before CI finished; chief will read the #370 e2e result directly.
- 2026-11-30: T-092 PR #371 opened; Fable review started.
- 2026-11-30: T-098 PR #372 opened; Fable review started.
- 2026-11-30: Merged #366 (T-097).
- 2026-11-30: Fable changes_needed on #371 (repoint to an existing member still posts into a filed period); sent back as fix 1. Index on vat_returns.vat_group_id -> T-099 (migration, blocked like T-067 on N-20).
- 2026-11-30: Fable approved #372 (T-098); minors -> T-100.
- 2026-11-30: Merged #367 (T-088). #369 e2e failed on RTL crawl request-failed net::ERR_ABORTED (navigation aborts) -> rerun + T-101.
- 2026-11-30: T-092 fix 0447a6e1 back with Fable for re-review.
- 2026-11-30: Fable approved #371 (T-092) fix 1; merge on green real-Postgres job.
- 2026-11-30: T-017 #370 moved the auth-portal and firm-tools steps to a production server; awaiting CI.
- 2026-11-30: Merged #373 (T-101: RTL crawl ignores navigation-aborted requests, /api/ included).
- 2026-11-30: Merged #368 (T-091) and #372 (T-098). #369 and #371 failed only on the ERR_ABORTED crawl flake; updated onto the base with #373. T-100 unblocked.
- 2026-11-30: T-017 #370: prod server works; auth-portal fixed for __Host- CSRF cookies over http (unverified); firm-tools found a real color-contrast bug -> T-102; #370 updated onto #373.
- 2026-11-30: T-100 PR #374 opened; Fable review started.
- 2026-11-30: Fable approved #374 (T-100); only minor: closureRead is trusted (not reachable today).
- 2026-11-30: T-102 PR #375: contrast failure was axe scanning the error state mid rise-in fade (4.35), not tokens; fix exempts [role=alert] from stagger-in.
- 2026-11-30: T-017 builder handed back: #370 head 57226c62 fixes stale pricing path and benign ERR_ABORTED; real findings: header brand link 32px tap target (T-103) and invoice list contrast (T-102, #375).
- 2026-11-30: Merged #369 (T-090), #371 (T-092), #374 (T-100), #375 (T-102) on 6/6 green; updated #370 onto the base.
- 2026-11-30: Dispatched T-103 (header brand tap target).
- 2026-11-30: #370 rerun with T-102: firm-tools now clean (no color-contrast); only the 42 header tap-target failures remain (T-103 #376).
- 2026-11-30: #376 boot gate perf budget failed on 2 attempts (CSS-only diff); updated branch. If it recurs on other PRs, ticket the perf-budget noise margin.
- 2026-11-30: Boot gate on #376: attempt 3 passed perf but hit ERR_ABORTED in einvoice-infrastructure-flow -> T-104; perf-budget noise -> T-105. Rerun attempt 4 started.
- 2026-11-30: Merged #376 (T-103) on attempt 4 (6/6). Updated #370 onto the base; expect auth-portal tap targets to pass.
- 2026-11-30: Merged #377 (T-104): all flow scripts use isIgnorableRequestFailure.
- 2026-11-30: Merged #378 (T-105): perf budget re-measures over-budget endpoints once before failing.
- 2026-11-30: #370 rerun: firm-tools clean; auth-portal still 42 tap-target fails, now 1 brand link per page (T-103 fixed the header one) -> T-106.
- 2026-11-30: Merged #379 (T-106: footer brand 44px hit area). Updated #370.
- 2026-11-30: Merged #370 (T-017): auth-portal and firm-tools e2e now run in CI against a production server, 6/6 green.
- 2026-11-30: Updated #303 #309 #314 #319 onto the base for fresh CI (old DB-harness reds were base failures). #313 conflicts -> builder resolving. Dispatched T-075. #358 (claude/acube-exchange, not a team ticket) left alone: Typecheck red.
- 2026-11-30: Merged #303 (T-034), #309 (T-042), #319 (T-051) after fresh 6/6 runs. #314 guard fails correctly (journal head 0168) -> T-037 retry.
- 2026-11-30: Merged #313 (T-024) after conflict merge (corpus.json: kept both sides), 6/6.
- 2026-11-30: Merged #314 (T-037): runbook head guard; head 0168, 0168 not yet rehearsed (owner rehearsal).
- 2026-11-30: Dispatched T-036 (docs only).
- 2026-11-30: Merged #381 (T-036).
- 2026-11-30: Merged #382 (T-107): CI DB-harness log now shows per-migration rehearsal lines (0168 13 ms, 80 files).
- 2026-11-30: Merged #380 (T-075): new parallel CI jobs e2e-flows (customer links, books pages, e-invoice client, dialog retry; 24 min) and e2e-sweep (trial+owner English slice; 10 min); full sweep matrix stays local pre-release. 8/8 green.
- 2026-11-30: T-075 builder found a real bug outside the CI slice: homepage native selects (visitor sweep) -> T-108.
- 2026-11-30: PM audit round 6: 15 verified findings -> T-110..T-121 (RBAC policy gaps, bill void as-of date, firm_admin report access, firm health/bulk-close/command-center money, portal mixed currency, CSRF, email intake, auto-reconcile, sales by product).
- 2026-11-30: Dispatched T-110, T-112, T-113, T-114, T-115, T-116 (6 builders). Held: T-111 (after T-110, same policy file), T-121 (after T-113, same file), T-108, T-117..T-120.
- 2026-11-30: T-112 #387: reversal row now dated with the kernel's reversal date; Fable review started.
- 2026-11-30: Merged #387 (T-112), Fable approved. Follow-ups: T-122 invoice-side locked-period void (pre-existing), T-123 extra void-path coverage.
- 2026-11-30: Dispatched T-122.
- 2026-11-30: T-115 #388 green; Fable review started. Builders exhausted the shared GitHub API limit polling CI.
- 2026-11-30: Fable changes_needed on #388 (T-115): calendar-period VAT match breaks staggered/monthly/group filers -> retry 1.
- 2026-11-30: T-122 #389 green: locked-period void keeps the payment row + negative payment_reversal row; Fable review started.
- 2026-11-30: Fable changes_needed on #389 (T-122): payment_reversal method not reserved (blocking) -> retry 1. Follow-ups -> T-124.
- 2026-11-30: T-110 #386: 6/8 new tests failed on base; Fable review started; crawl rerun (base is green, failures differ per run).
- 2026-11-30: T-114 #385 8/8 green; Fable review started.
- 2026-11-30: T-114 #385 Fable approve; merged. Follow-up T-125 (partial A/R flag, ?? 0 consumers).
- 2026-11-30: T-110 #386 Fable approve; waiting on full route crawl. Follow-ups T-126 (receipt upload auto-post RBAC, template scheduler creator check, autopilot UI gating), T-127 (CT lifecycle filed->reviewed and void atomicity).
- 2026-11-30: Dispatched T-125 and T-108. T-117 held until T-125 merges (same firm-command-center files).
- 2026-11-30: T-115 retry 1 #388 8/8 green; Fable re-review.
- 2026-11-30: T-113 #384 8/8 green; Fable review.
- 2026-11-30: Opened T-128 (firm chunk crawl failure seen 4 times) and dispatched with T-118.
- 2026-11-30: T-110 #386 merged (Fable approve, 8/8). T-111 next when a builder slot frees (6/6 busy).
- 2026-11-30: T-116 #383 chief review ok (per-currency grouping, no summing; cards hidden when no open invoices); merged. Dispatched T-111.
- 2026-11-30: T-115 #388 Fable approve on re-review; merged. Follow-up T-129. Dispatched T-111 after T-116 merged.
- 2026-11-30: T-113 #384 Fable approve; merged. Follow-ups T-130 (P1 same leak: audit-log, ecommerce, verify consolidation/onboarding) and T-131 (assertReportAccess 404 + guard). T-121 unblocked.
- 2026-11-30: T-108 #390 chief review ok; waiting CI. Dispatched T-130.
- 2026-11-30: T-128 #392 cause found (notification bell lazily imported reportCatalog when a report-delivery notification existed); chief ok, waiting CI (GitHub API limit exhausted). Dispatched T-121.
- 2026-11-30: T-122 retry 1 #389 8/8; Fable re-review. Dispatched T-119.
- 2026-11-30: T-108 #390 merged (8/8). T-128 #392 failed i18n ratchet (6 English lookup titles); retry 1 sent to builder.
