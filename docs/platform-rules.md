# Platform rules (ledger, reporting, tenancy, RBAC, FX)

Moved verbatim from AGENTS.md (indexed there). Lines are normative engineering notes.

- Testing, guard and database-harness rules (`npm run test:db`, route matrix, `npm run check`
  guards and baselines) live in [testing-runtime.md](testing-runtime.md).
- Write routes should validate with `strictBody` (`server/http/strict-body.ts`, see its README)
  and shared primitives in `shared/validators/`; money math uses integer fils via
  `shared/money.ts`. Cross-workstream calls go through `server/platform/` (service registry,
  domain events, job registry).
- UI copy goes into namespaced catalogs `client/src/locales/{en,ar}/*.json` (used via `<T k>` /
  `t["ns.key"]`); use logical CSS properties for RTL. `node tests/e2e/a11y-crawl.mjs [--rtl]` runs
  the axe/keyboard crawl.
  Report catalog labels stay English in `reportCatalog.ts`; Arabic lives in the keyed overlay
  `client/src/locales/ar-catalog/reportCatalog.json` (`useCatalogText()` in
  `client/src/lib/reportCatalogText.ts`, coverage in `tests/unit/report-catalog-arabic.test.ts`).
  Every user-visible catalog field is listed in `client/src/lib/reportCatalogFields.ts` (key
  `reportCatalog.<kind>.<id>.<field path>`); comparison metrics are `reportCatalog.metric.<id>.*`;
  strings the report hooks generate at runtime live in `reportCatalogGenerated.ts` (exact UI text
  `reportCatalog.ui.*`, templated sentences `reportCatalog.pat.*`). Surfaces translate with
  `ct(kind, id, field, fallback)`, `ct.cx(english)` or `ct.deep(model)` (render side only: exports
  and API payloads stay English; raw enum values such as statuses are never translated by value).
  `node tests/e2e/report-catalog-arabic-probe.mjs` (BASE_URL) checks Reports Advanced tools,
  onboarding automations, Dashboard, command palette and mobile nav for English lines.
  `npm run e2e:arabic-runtime` (`tests/e2e/arabic-runtime-crawl.mjs`, BASE_URL) counts rendered
  English text nodes on the 22 launch routes in Arabic mode (target 0); the i18n ratchet also scans
  `client/src/lib` + `client/src/hooks` string properties (baseline 0, `i18n-ignore-file:` for non-UI
  files).
- After a merged build, refresh the bundle baseline with
  `node scripts/check-bundle-budget.mjs --update`.
- Every journal write goes through the ledger kernel in `server/ledger/` (frozen API in
  `index.ts`, rules in its README): `postJournal`, `reverseEntry` / `voidEntry` /
  `reverseBySource`, `withLedgerTx` (pass `ctx.tx` to post inside your own transaction). Exact fils
  balance, account/period guards, in-transaction numbering under `pg_advisory_xact_lock`,
  idempotency keys and one-reversal-per-entry live there. `storage.createJournalEntry` is a legacy
  adapter over the kernel; new code must not add call sites (ratchet
  `scripts/guard-baselines/ledger-writes.json`). Drafts are deleted only with `deleteDraft`
  (journal delete route, `safeDeleteInvoice` for draft credit notes); a document with posted
  entries answers 409 and must be voided or reversed. Reversed/voided originals keep `status = posted`;
  use `journalLifecycle` for the lifecycle. Year-end close posts through the kernel
  (`ledgerClosePostingPort`, kind `year_end_close`); FX revaluation posts kind `revaluation` with a
  linked next-day reversal; receipt post/revise use `postJournal` + `reverseBySource`.
- Firm A/R (portfolio, `/firm/overview`, command centre, bookkeeper dashboard) comes only from
  `server/reporting/firm-receivables.ts` (settlement fragments, grouped by company, base currency) and
  `server/services/firm/receivables.service.ts` (AED through `fx.convert` with the company id). Never
  sum `invoices.total` for a firm figure. Firm "Revenue" (client table, dashboard total, period
  comparison) is one definition: GL revenue per company (`revenueByCompany`: income accounts in the
  P&L revenue section, ex-VAT, net of credit notes, closing entries excluded, journal date), AED via
  `fx.convert`; no rate = null and the total says it is partial. Assigned staff come from `firm_staff_assignments`, never from
  `users.is_admin`. `GET /firm/clients` is a fixed number of grouped queries and returns an allow-listed
  column set (no WPS or IBAN fields); `GET /firm/client-links` is scoped like the client list; a client
  outside the caller's firm is a 404 through `denyClientAccess`.
- System journal text is a key, not English: an entry memo is `journalMemo(key, params)` and every
  system LINE description is `journalLine(key, params)` (`shared/journal-memo.ts`, columns
  `memo_key`/`memo_params` and `line_key`/`line_params`, migrations 0131/0132). Add the template
  and `journal.memo.line.<key>` in both catalogs; `shared/journal-memo-render.ts` renders it in
  the UI, the GL PDF and the Excel exports (old rows fall back to the pattern matcher). A stock
  line names its document with `docKind` + `ref`. `tests/unit/journal-memo-registry.test.ts`
  fails on a raw English `memo:` or line `description:` in server code.
- Draft journals are removed with the kernel's `deleteDraft(entryId, ctx)` (conditional on
  `status = 'draft'`, audited); never `DELETE FROM journal_entries` directly.
- Cash settlement seams are late-bound through `server/platform/service-registry.ts`:
  `invoices.recordPayment` / `invoices.reversePayment` (`server/services/invoice-payment.service.ts`)
  and `bills.recordPayment` / `bills.reversePayment` (`server/services/bill-payment.service.ts`;
  reverse = `voidBillPayment`). Both reverse functions take an optional `tx` so a caller can run
  them inside its own `withLedgerTx`. Do not call `storage.recordInvoicePayment` or write
  `invoice_payments` / `bill_payments` from other modules.
- Payment accounts (X5): a payment (bill, invoice, payroll, receipt) posts to a postable cash/bank
  leaf. With no account chosen the default is the primary bank account's GL
  (`server/services/payment-accounts.service.ts`: earliest active managed bank account,
  preferring the payment currency; 1010 for cash; 1020 only while it is a leaf). A managed bank
  account's auto-created GL (1021..) sits under 1020, which then becomes a header. The ledger
  kernel refuses postings to any header account (`ACCOUNT_IS_HEADER`; reversals may still
  mirror old postings). Legacy payments on 1020 or a header: `scripts/qa/repair-misposted-payments.ts`
  (read-only finder; `--apply` reverses and re-records through the settlement seams).
- Bank reconciliation state changes only through `server/services/bank-reconciliation.service.ts`:
  `applyMatch` (row lock, `is_reconciled` guard, period lock, idempotency key, allocations in
  `bank_transaction_matches`) and `unmatchTransaction` (reverses exactly what the match created:
  kernel reversal, payment reversal through the seams above, draft removal via `deleteDraft`).
  Verify with `tests/db/banking-reconciliation.test.ts`.
- Voiding an invoice payment (`invoices.reversePayment`, T-122): when the GL reversal lands on the
  day of the payment's journal the `invoice_payments` row is deleted; otherwise (locked period or an
  explicit date) the row is kept and a negative `method = 'payment_reversal'` row (reference = the
  payment id, dated like the GL reversal) offsets it, so as-of aging ties to GL 1040. `payment_reversal`
  is a reserved method (`recordInvoicePayment` refuses it). Sums over `invoice_payments` need no
  change; every reader that asks "does a receipt exist" (VAT tax point, relief recovery, repair
  finders, the e-invoice cash-sale payment means, T-124) must filter with `liveReceiptSql` from
  `server/reporting/settlement.ts`. T-124: a payment whose journal was already reversed elsewhere
  also gets its row kept plus a reversal row dated like that existing reversal entry. The same-day
  delete stays (payment and reversal on one day net to zero on every date) as does delete for a
  payment with no journal (nothing in the GL). Read APIs mark `voided` / `reversesPaymentId`
  (`server/services/payment-reversal-markers.ts`; docs/api/README.md). Migration-factory batch
  reversal and tie-out ignore reversal rows of the batch's own payments.
- Payroll lives in `server/services/payroll/` (`runs.ts` state machine calculate → approve → pay
  with kernel accrual/payment entries and unapprove/unpay reversals, `settlement.ts` final
  settlement, `wps.ts` + `server/services/wps-sif.service.ts` SIF generation/pre-validation,
  `leave.ts`, `payslip.ts`, `legal-params.ts`; legal defaults in `docs/payroll-legal-parameters.md`).
  Run status is server-owned; verify with `tests/db/payroll-runs.test.ts`.
- Vendors are a master table (`server/services/vendor.service.ts`, `/api/companies/:companyId/vendors`):
  bills resolve/link a vendor by TRN or name; statements and aging read it.
- `GET /api/companies/:companyId/invoices` is cursor-paginated by default
  (`{ items, nextCursor, limit }`, default 50, max 200; `status` also accepts derived `open` /
  `overdue`). Callers that aggregate over every invoice must pass `?all=true` (Dashboard, Reports,
  CreditNotes, BankReconciliation) and keep the `["/api/companies", id, "invoices"]` query key so
  invalidations still match. Invoices and BillPay read the dashboard drill-through `?status=`.
- Document numbers come only from `server/services/invoice-numbering.service.ts`
  (`allocateInvoiceNumber`, inside the document's insert transaction, so a failed save rolls the
  number back). Each doc type (`invoice`, `cash_sale`, `credit_note`, `debit_note`, `quote`) has
  its own per-company series and Settings › Numbering row; prefixes are unique across types.
  Cash sales (owner decision 2026-11-18) use the `cash_sale` series (default `CS`), never the
  tax-invoice one; cash sales from before migration 0130 kept their `INV-` numbers.
- Statements, trial balance, aging, cash flow and corporate-tax figures read the reporting kernel in
  `server/reporting/` (see its README); other ledger readers should use it or `NOT_CLOSING_SQL`.
- Tenant-owned rows are loaded with `server/tenancy` (`scopedGet` / `scopedUpdate` /
  `scopedDelete` / `requireOwned`): a row in another tenant is a 404, never a 403.
- Company roles are enforced centrally by `server/middleware/companyRolePolicy.ts`
  (`POLICY_RULES`, permissions in `shared/permissions.ts`), mounted on `/api` before every route
  module. Unlisted company-scoped requests need `reports.read` (reads) or `documents.write`
  (mutations); non-members naming a company get 404 "Company not found" (same as a missing
  company; only a non-member with a firm link to it, such as external practice staff on their own
  firm's client, keeps 403 `COMPANY_ACCESS_DENIED`), non-members addressing another tenant's row
  id get 404; a member whose role lacks the permission gets 403 `PERMISSION_DENIED`. Add a rule for new sensitive routes and add new
  row-id path prefixes to `RESOURCES`. `RBAC_ENFORCE=enforce` (default) | `report` | `off`; fix
  test fixtures by giving users the right `company_users.role`, never by turning enforcement off.
- Firm-linked staff get 403 from permission-carrying guards (`denyNonMember`, `assertScopedCompanyPermission`)
  and 404 from in-route reachability guards (`assertCompanyReachable`, `requireCompanyAccess`); anyone else gets 404.
- Company scope, decision (T-165): company-app routes (`/api/companies/:companyId/...`) answer 404 to unassigned
  own-firm staff through `requireCompanyScope` / `assertCompanyReachable`, while `/firm/...` routes answer 403 through
  `denyClientAccess` (the caller is inside the firm and may know the client exists). `npm run check` runs
  `scripts/check-company-scope.mjs`, which flags every route with `:companyId` or `/companies/:id` and no recognised
  scope check, counted per route in `scripts/guard-baselines/company-scope.json`; new routes use `requireCompanyScope`.
- Status and transition routes need the permission of what they do, not just `documents.write`:
  anything that writes or reverses journal entries (`PATCH /invoices/:id/status` issue/void,
  credit-note issue/void, invoice credit/debit notes, customer payments, customer-credit apply/
  refund, FX revaluation undo) is `ledger.post`, the same as `POST /invoices/:id/post`.
  Foreign ids in write payloads (account, product, contact, cost centre, vendor) are checked with
  `assertRefsOwned` (`server/tenancy`) at write time and answer 404 `<KIND>_NOT_FOUND`.
  `/portal/*` staff routes are outside the central policy and check the role themselves (viewers
  may list link metadata, `documents.write` mints/revokes). `GET /companies/:id/activity-logs`
  merges audit rows (IP, user agent, before/after), so it needs `settings.company`,
  `documents.approve` or `ledger.post`; viewers and employees get 403 like the audit-log API.
- UI gating: `useCompanyPermission()` (`client/src/hooks/useCompanyPermission.ts`) reads
  `GET /companies/:id/team/me` (built from `shared/permissions.ts`) and `gate(permission)` returns
  `disabled` + a tooltip for controls the role cannot use. Unknown access never hides a control
  (the server still refuses). A 403 list must render as "no access", never as empty data.
- `TRUST_PROXY_HOPS` (default 1, warning in production when unset) sets Express `trust proxy` for
  `req.ip` and per-IP rate limits; `true` is refused.
- One VAT jurisdiction: UAE (5% standard). Saudi ZATCA and the 15% KSA rate were removed in STEP2
  (migration 0133); do not reintroduce country-specific rates without an owner decision.
- VAT registration date (T-555): `computeVat201` for a single company drops documents dated before `companies.tax_registration_date` (Dubai day) and warns `VAT_PRE_REGISTRATION_EXCLUDED`; return adjustments still match the filing period; the VAT group path ignores member registration dates (group membership governs).
- FX rate convention: a row (X, Y, r) means 1 X = r Y; company rates are stored as (foreign, base)
  with `company_id` set (NULL = admin-only system row) and `rate_type` spot | closing | average.
  Migration 0094 assigns pre-0094 non-FTA rates to the company only when the database has exactly
  one company; on multi-company databases they are flagged `legacy_unscoped` and ignored by
  lookups (re-enter them per company), and inverted manual rows are rewritten to (foreign, AED)
  with `legacy_inverted = true` (`scripts/qa/find-inverted-rates.mjs` lists them).
- Accounting-firm features are NR-internal (the owner's own firm runs them). There is no public
  firm sign-up: the landing page has no "for accounting firms" section or anchor, and
  `POST /api/firms/apply` answers 403 `FIRM_SIGNUP_CLOSED` unless `FIRM_SELF_SIGNUP=true` is set for
  a supervised onboarding (tests that onboard a second firm set it explicitly; platform admins still
  approve each application). Firm users get `firm_role` from platform staff, never from `/register`.
- Practice package (B1, `docs/release/B1-PRACTICE-AUDIT.md`): external practices stay refused on
  `/api/firm/*` (403 `NR_FIRM_ONLY`) until the owner sets `FIRM_EXTERNAL_PRACTICES=true`. Their reach is
  only clients that accepted their `firm_client_links` row and is re-read on every request
  (`linkInForceSql`, `firmGrantOutOfForce`): status, `starts_at`/`ends_at`, `access_level` (caps the staff
  company role). A person can be on several rosters (`firm_members` is unique per firm and user) and only
  joins a further one by accepting `firm_member_invitations`; `X-Firm-Id` picks the roster. External staff
  below firm owner reach a client only after the client owner approves them
  (`firm_staff_access_requests`); `firm_staff_assignments.firm_id` plus a DB trigger tie each assignment to
  a rostered person and an active link. A queued `report_delivery` mail is re-authorised against the user
  who queued it when it is sent. Practice is sold by quote (`practice_quote_requests`, no price anywhere);
  acceptance creates `practice_commercial_engagements` and grants no access to any company.
- Free trial (owner decision): every new company gets a `TRIAL_DAYS` (14) free trial of all
  features, no card required (`shared/trial.ts`, with the end behaviour constant). The trial start
  is the company's subscription row `created_at` (existing companies count from their row), and
  `/billing/subscription` returns `trial { daysLeft, ended, ... }` for a company on no paid plan. Nothing is
  locked when it ends: the dashboard and subscription page show a trial banner ("X days left" /
  "Your trial has ended - contact us to choose a plan", mailto support@muhasib.ai), and monthly
  invoice/receipt/seat figures stay unenforced until the owner decides. The public "14-day free
  trial, no card required" claim must equal `TRIAL_DAYS` (tests/unit/trial-pricing.test.ts). Cost/abuse
  caps stay hard whatever `BILLING_ENFORCEMENT` says:
  AI credits (402 `USAGE_LIMIT_REACHED`), storage (402 `STORAGE_LIMIT_REACHED`, receipts images plus
  journal attachments) and companies per user (403 `COMPANY_LIMIT_REACHED`). They apply when
  `costCapsEnforced()` is true (`BILLING_ENFORCEMENT=true`, or production, or
  `COST_CAPS_ENFORCEMENT=true`); `COST_CAPS_ENFORCEMENT=false` switches them off for a dev database.
  AI allowance per plan (T-719, `AI_ALLOWANCE` in shared/plans.ts): credits 50/300/500 (Starter/Professional/Enterprise), 1,500 (Managed, Practice), trial 100; E-invoicing and no plan 0 = AI refused, never unlimited. The monthly AI cost cap in USD is plan-aware (`aiCostCapUsdPerMonth` 2/6/10/30, trial 2): `ai_usage_limits` row > plan > `AI_MONTHLY_COST_CAP_USD` > built-in default (`usage-meter.ts`), and applies to every caller of a company (NR firm staff included). The owner is notified at 80% and 100% of the month's credits once per month (`ai.allowance`, event key `<companyId>:<yyyy-mm>:<80|100>`).
  Each code has Arabic copy in `forms.serverErrors.<CODE>`. While Stripe is not configured
  `/billing/subscription` returns `checkoutAvailable: false` and the app shows "Contact us to
  upgrade" (mailto support@muhasib.ai); checkout itself answers 503 `STRIPE_NOT_CONFIGURED`.
- Toasts: never pass an English literal to `toast({ title, description })`; use
  `translateNow("toasts.<key>")` (catalog `locales/{en,ar}/toasts.json`, or `shell.toast*` on public
  auth pages) and `formatMessage` for values. `tests/unit/x6b-first-hour-ux.test.ts` fails on a
  literal. Counted nouns use the ICU-style `{count, plural, one {# bill} other {# bills}}` form that
  `formatMessage` understands (Arabic has zero/one/two/few/many).

## Go-live (opening balances)

One model for every migrating company (D1, accounting re-audit 3: N1-N4, N7, N14).

- Every account with a sub-ledger is posted by that sub-ledger's own opening seam, each against
  Opening Balance Equity 3040 and each with `entry_kind = 'opening'`: open invoices / bills
  (A/R 1040, A/P 2010, documents mode), opening stock (1070), the asset register's opening import
  (PPE cost and accumulated depreciation, fixed-asset sub-type accounts) and the employees'
  opening gratuity provisions (2036, `server/services/payroll/opening-gratuity.ts`).
- The opening trial balance (`server/services/migration-import`) is one opening entry on the
  cut-over date. Its line for a sub-ledger account is checked against the sub-ledger and moved to
  3040 instead of being posted, so 3040 nets to zero once every opening document is in and
  nothing is counted twice whatever the order. Stock, assets and employees come first (the trial
  balance is refused when they differ); open invoices / bills may follow, and until they arrive
  the month-end checklist step `opening_balances` stays incomplete.
- Gratuity: the employee records are the one source. Saving an opening provision on the employee
  form books it at once; the seam posts only the difference between the employees' provisions and
  every opening entry on 2036 (whatever posted it), so a doubled 2036 is reversed, not repeated.
- PPE: the register carries it. After an opening trial balance is committed an opening register
  import is refused (409 `OPENING_TB_ALREADY_COMMITTED`); later assets are bought with a payment
  account or on a bill. Month end ties PPE on the GL to the register (`fixed_assets` tie).
- VAT: at a cut-over that ends a tax period the VAT balance belongs to a return filed outside
  Muhasib and is carried on 2040. With a cut-over inside a tax period, that period's pre-go-live
  VAT may stay on 2020 / 1050 (a `vat` control leg of the opening entry): the period's return
  reports it in the adjustment column and its settlement clears it, so 2020 / 1050 end at 0.
  A return adjustment (output / input correction, voluntary disclosure) has no GL side, so one
  for VAT from before the go-live date (a return period starting on or before the latest
  committed import cut-over, or correcting such a period) is refused (422
  `VAT_PRE_GO_LIVE_ADJUSTMENT`): VAT carried elsewhere (e.g. 2040) is moved onto 2020 / 1050 by
  a reasoned VAT journal dated in the open period, which the return reports as an adjustment.
- GRNI (2015) is written only by purchase-order receipts and their bills; a manual stock
  purchase names the account it was paid from (422 `COUNTER_ACCOUNT_REQUIRED`). Month end ties
  2015 to the receipts not yet billed (`grni` tie).
- Cash flow: opening entries (`OPENING_ENTRY_SQL` in `server/reporting/ledger-query.ts`) are not
  cash flows of any section (IAS 7.45). When go-live falls inside the period their cash is part
  of the opening cash (`openingPosition` on the statement) and their profit-or-loss lines are not
  in the indirect method's net income, so direct and indirect agree.

## Customer-facing error codes (G3)

- Every 4xx a customer can trigger carries a stable `code` (`DomainError`, or `{ message, code }`);
  no raw `{ message }` response in the customer route modules (`tests/unit/server-error-copy.test.ts`).
- Each code has a specific sentence in both languages: `serverErrors.<CODE>` in
  `client/src/locales/{en,ar}/serverErrors.json` (older codes: `forms.serverErrors.<CODE>`).
  The test scans `server/` and `shared/` and fails when a code has no en and ar copy; only
  machine-only codes (webhooks, provider callbacks) are listed as exempt, with a reason.
- `localizeApiError` (`client/src/lib/validation-messages.ts`) resolves it: Arabic always uses the
  catalog sentence; English uses it when the server only sent the generic words of the code
  (a `DomainError` without its own message). The status-based Arabic sentence is the last resort.
- Validation errors name each field by its form label (`serverErrors.field.<id>`), never the raw
  id; add a label when a new field can fail server validation.

## Trial, plan choice and process time zone (STEP4)

- One state rule: `client/src/lib/plan-state.ts` maps {trial running, ended} x {no choice, chosen,
  activation requested} to a phase and its one call to action. Subscription, `TrialBanner`,
  `PlanLockBanner`, `PlanLimitDialog` and the plan-choice emails all read it; add a state there,
  never branch separately. Choosing a plan never keeps a workspace working: only activation does.
- Plan names inside sentences use `marketing.prPlanPhrase_<id>` (Arabic "خطة المبتدئ", "الخطة
  الاحترافية", "خطة المؤسسات"; the email `PLAN_NAMES` carries the same forms).
- The trial end is `trialEndDate` in `shared/trial.ts`; the gate, the subscription API and the
  banners all read it (no rounding of the trial length).
- The server process runs in `TZ=UTC` (`server/config/pin-timezone.ts`, Dockerfile, compose).
  Timestamp columns carry no zone; dates people read and the once-a-day email keys use `Asia/Dubai`.
- In a read-only workspace `ReadOnlyForms` disables write forms under the lock banner; mark a form
  `data-readonly-ok` (or `role="search"`) to keep it usable.

## Customer portal identity (STEP5)

- Portal access comes only from `customer_portal_accounts` (user to one contact of one company). A
  `client_portal` user is never a `company_users` member: `storage.getUserRole`,
  `getCompaniesByUserId` and `getCompanyRolesByUserId` ignore such rows and the RBAC policy answers
  403 `PORTAL_USER_APP_DENIED` for company routes. Every portal query is scoped by (company,
  contact); another contact's document is a 404.
- Invitations (`customer_portal_invitations`) store only the SHA-256 of a 256-bit token, expire in
  7 days and are single use. The link carries the token in the URL fragment; opening it (GET) never
  consumes it, only the accept POST does, in one transaction that locks the row.
- Staff routes live under `/api/companies/:companyId/...` (RBAC rule, plan gate `customerPortal`,
  verified email, strictBody). `/api/portal/*` is CSRF-exempt only for the token and OTP routes.
- Portal pages (`/client-portal`, `/portal`) are always open in `PLAN_LOCK_ALWAYS_OPEN`.
- Overdue in the portal is a calendar rule (`contactInvoices`): an invoice with an open balance
  whose due date (Asia/Dubai date) is before today is overdue, partly paid or not; due today is
  not. "Next payment due" is the earliest open invoice that is not overdue. With no email provider
  an invite (single or bulk) is `queued`, never reported as sent, and no link is returned to the
  inviter; the bulk dialog says so. The customer's display name is edited via
  `PATCH /api/client-portal/profile` (name only). The portal data is prefetched on sign-in (`client/src/lib/portal-prefetch.ts`).

### Reviewing legacy firm access

Offboarding and role downgrades that would leave higher company permissions in place return `UNRESOLVED_FIRM_ACCESS` with the company and membership IDs when a historical firm grant cannot be matched to its original membership. The transaction preserves the unresolved grant so the company owner can review it.

The owner can list reviewable memberships with `GET /api/companies/:companyId/team/firm-access-review`. Use `POST` on the same path with `membershipId` and a `decision` of `independent` or `revoke`. Confirming independence keeps the company's direct membership. Revoking removes that membership. Retry offboarding after the listed memberships have been reviewed.

## Deployment feature exclusions (T-320, DISABLED_FEATURES)

A supervised pilot can keep features out of reach with the env var `DISABLED_FEATURES` (comma
list, parsed and validated at boot in `server/config/env.ts`; ids in `shared/pilot-exclusions.ts`;
blank = no change, an unknown id or `bookkeeping`/`einvoiceCore` stops boot).

- Groups: `aiAssistant` (`/api/ai/*`, `/api/ask*`, AI GL queue, anomalies, forecasts, receipt OCR
  `ocr/status` + `ocr/process`, firm bulk OCR), `payroll` (employees, payroll runs/items, payslips),
  `customerPortal` (staff invitations/contacts/accounts, portal login, `/api/portal/<token>/*`,
  `/api/client-portal/*`), `einvoiceTransmission` (submit, resubmit, refresh-status, cancel,
  confirm-environment, inbound poll, A-Cube, exchange, lifecycle, ASP partner, provider webhooks,
  approver links; local drafting, validation, XML preview, settings and archive stay),
  `documentIntake` (`webhooks/email-intake`, `firm/email-intake/*`, document requirements and chases),
  `smsMessaging` (no route: the dunning scheduler's `sms` channel is settled `skipped` with
  `sms_messaging_disabled`, Twilio is never called, the SMS switch leaves the reminder rule dialog),
  `outboundWebhooks` (`companies/*/webhooks`, `webhooks/events`, `webhooks/:uuid/*`; enqueue,
  `attemptWebhookDelivery` and the `webhooks.deliveryRetry` job, so no request reaches a customer
  URL; `/api/webhooks/<provider>` callbacks are untouched; the Developer settings tab is hidden),
  `thirdPartyConnectors` (`integrations/ecommerce/*` Shopify and Stripe payouts, `integrations/google-sheets/*`,
  the admin Sheets test and the Sheets delivery channel through `googleSheetsDeliveryAvailable`;
  Xero, QuickBooks, Zoho, Foodics and Salla have no connect or sync route or job today, so there is
  nothing more to refuse; `/integrations-hub` is hidden) and `socialLogin` (`auth/oauth/*`; the
  providers endpoint 404s so the sign-in page shows no buttons; password sign-in is unaffected).
  Recommended full pilot value: `DISABLED_FEATURES=aiAssistant,payroll,customerPortal,einvoiceTransmission,documentIntake,smsMessaging,outboundWebhooks,thirdPartyConnectors,socialLogin`.
  Any other plan-feature id also works: the routes the plan gate table names for it are refused for
  every method. WARNING: the refusal covers reads too, so ids whose routes core bookkeeping reads
  (`invoicePayment`, `monthEnd`, `recurringInvoices`, `purchaseOrders`, `expenseClaims`,
  `costCenters`, `corporateTax`) would 404 those screens; use them only when that is the intent.
  `quotes`, `creditNotes`, `invoiceTemplates`, `bankImport`, `advancedReports` and `multiCurrency`
  are refused at boot (no server effect, or core reads). `aiAssistant`, `payroll` and
  `customerPortal` take the union of the group table and the plan gate table. The supplier-invoice
  capture (`bills/capture`) and the receipt autopilot auto-post (`autoPostManualReceipt`) are part of
  `aiAssistant`; `month-end/ai-validation` is deterministic (no provider call) and stays open.
- Server: `pilotFeatureExclusionPolicy` (`server/middleware/pilotFeatureExclusions.ts`) is the first
  middleware on `/api`. It refuses EVERY method with `404 { code: "FEATURE_DISABLED", feature }`
  (404, like a row of another tenant, so the area looks absent). Background jobs of a disabled
  feature are not registered (`server/config/pilot-exclusions.ts` JOB_FEATURES).
- Client: `GET /api/auth/me` carries `disabledFeatures`; nav, command palette, dashboard chips and
  routes hide/404 through `useDisabledFeatures`.
- Add a route for a feature to the group table in the middleware when you add one.

## Recurring invoices: line fidelity (T-1080)

- A template's `lines_json` keeps every field of an invoice line: line discount, product, cost
  centre, income account, profit-margin scheme and supply type (same `invoiceLinesSchema` as an
  invoice). The editor carries the fields it cannot show (`client/src/lib/recurring-lines.ts`) and
  its cycle total uses the invoice engine, so the first generated invoice equals the source to the
  fils and an unedited save stores the same lines. Product, cost centre and income account must
  belong to the company.
- A document-level discount and reverse charge have no home in a template (no column): "Make
  recurring" refuses such an invoice with a message. Putting them in a template needs a migration.

## Recurring invoices: catch-up

- Nothing is backdated and nothing missed is auto-issued. A template that fell behind handles every
  run date up to and including min(today in Dubai, end date), oldest first, up to 24 periods per
  template per tick (the rest follow on the next tick). The template ends only after the last
  in-range period is handled; the schedule advances past each period in the same transaction as its
  invoice, under the existing `FOR UPDATE SKIP LOCKED` claim, so no period is created twice.
- The current period (the latest run date at or before today and the end date) behaves as always:
  dated today (Dubai), issued when the template auto-issues, emailed when auto-send is on.
- Every older missed period becomes a DRAFT dated today, with `supply_date` set to that period and a
  customer-safe note ("Services for the period starting <date>"; invoice notes reach the UBL
  `cbc:Note` and the buyer, so no template id or instruction goes there). It is not issued, has no journal entry and sends no email, so
  period locks, filed VAT returns and missing historic FX rates cannot stall the template. (Drafts
  take a number from the current series, like any recurring draft.) The user reviews and issues
  them. The template and period link lives in the audit rows and the template's last-run message.
- Issuing a catch-up draft later: its tax point is `LEAST(date, supply_date)`, i.e. the supply-date
  VAT period, not the issue date. If that VAT period is filed the issue is refused with 409
  `VAT_PERIOD_FILED` (the blocker is `supply_date`, not the invoice date: the user must change the
  supply date or correct the figures through an Art. 70 correction or voluntary disclosure). If the
  period is open, the output VAT lands in that period while the revenue entry is dated on the
  invoice date. Whether a periodic supply should instead take the invoice date (Art. 26) is an
  open accountant check; the current behaviour never posts silently into a filed period.
- When drafts were created, the template's last-run message says "Created N draft invoices for
  missed periods <dates> - review and issue them" and `recurring_invoice.catch_up_drafts` is
  written to the audit log, one row per draft inside that period's transaction (so a crash
  mid-tick never leaves a draft without its trail; en/ar labels in `adminConsole.json`). The
  template's summary message is written after the tick, best effort; each draft's own
  transaction already sets the template's last-run message.
- Known, pre-existing: `advanceByInterval` month-end drift (31 Jan becomes 3 Mar) is unchanged.
- Extending the end date of an ended (deactivated) template does not restart it: it stays paused
  until the user resumes it.
