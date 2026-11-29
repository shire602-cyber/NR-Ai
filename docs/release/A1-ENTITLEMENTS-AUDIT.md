# A1: one entitlement and price contract (audit and decisions)

Branch `claude/a1-entitlements`. Single price source: `shared/plans.ts` (AGENTS.md rule). The brief
named `shared/billing-plans.ts`; that file does not exist and was not created.

## Decisions this work encodes

- Five packages in this order: Free, Starter, Professional, Enterprise, Practice (`PLAN_IDS`).
- Monthly AED 0 / 49 / 129 / 299; annual totals AED 0 / 468 / 1,188 / 2,988 (explicit, never derived).
  PR 259 already stored these; the audit found no mismatch. Practice has **no published price**
  (`pricing: null`, `quote: true`), no Stripe price and no checkout; only an NR admin assigns it.
- E-invoicing (preparing and validating XML) is the `einvoicing` feature, minimum plan `free`: all five.
- **The trial now ends on Free, not in a lock.** Before A1 a company past its 14 days without a paid
  plan was read-only (`PLAN_REQUIRED`). With a Free package that is no longer coherent, so the state
  `expired` became `free`: bookkeeping writes work, modules outside Free answer `403 TIER_LOCKED`,
  reads and exports always work. `trialAccessPolicy`, `refuseExpiredTrial` and the `trialLocked`
  API field were removed. **Owner to confirm** (it reverses the 2026-11-18 "read-only after trial" decision).
- Free limits besides invoices (not in the brief; carried over from the legacy Free row that
  `ensureFreeSubscription` always wrote): 1 company, unlimited users, 20 receipts a month, 10 AI
  credits, 1 GB storage. **Owner to confirm.** No price was invented for anything, including e-invoice
  network usage.

## What counts as an invoice against the allowance (one rule)

`server/services/billing/invoice-quota.ts`: a row in `invoices` with `invoice_type = 'invoice'`,
`source <> 'import'`, created in the current **Dubai calendar month** (UTC+4, no DST).

- Counts: drafts, issued, paid and voided invoices; cash sales; recurring invoices; quote
  conversions; API and connector drafts (all are new accounting documents that took a number).
- Does not count: credit notes, debit notes, historical/spreadsheet imports, last month's invoices.
- Deleting a draft frees its slot (the count is read from the table, there is no separate counter to drift).
- Limits come from the entitlement: Free 20, Starter 200, trial / Professional / Enterprise /
  Practice unlimited, firm-billed client books not metered. Platform admins are not exempt at the
  boundary (the allowance belongs to the company).

Enforcement: `claimInvoiceSlot(tx, companyId, {idempotencyKey})` is called **inside the transaction that
inserts the invoice**, before the number is allocated, in every creation path (`createInvoiceDraft`,
quote conversion, cash sale, connector drafts, recurring generation). It takes
`pg_advisory_xact_lock(hashtextextended('invoice-quota:<company>'))`, so concurrent creates for one
company serialise their count-and-insert, then counts and refuses with
`402 INVOICE_LIMIT_REACHED` (`details: {used, limit, period, currentTier}`; `forms.serverErrors.INVOICE_LIMIT_REACHED`
in en and ar). The old route-level counter for `POST companies/*/invoices` was removed (it was
reserve-then-release on the route and was bypassed by every other creation path).

Idempotent retries (no migration): `POST /api/companies/:id/invoices` reads `Idempotency-Key`
(8-128 chars `[A-Za-z0-9._:-]`). The claim is stored as a `usage_counters` row under the reserved
period `idem` (metric `idem:inv:<sha256(key)>:<invoiceId>`), written in the same transaction as the
invoice and pruned after 72 hours. A retry returns the same invoice (`200`, `Idempotent-Replay: true`),
creates nothing, writes no second audit row and takes no slot, so the retried 20th is never refused as
the 21st. A request without a key is never deduplicated. A dedicated `idempotency_keys` table would
be cleaner; it needs a migration and was left out on instruction.

## Acceptance audit

| Item                                                                | Status                                            | Evidence                                                                                                                                                                                                      | Gap / follow-up                                                                                                                               |
| ------------------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Compare API (`GET /api/billing/plans`) for every tier and cycle     | Fixed                                             | `publicPlanCatalog()` lists all five; `tests/unit/a1-entitlement-contract.test.ts`, `tests/db/a1-invoice-allowance.test.ts` (API 49/468, 129/1188, 299/2988, Practice null)                                   | none                                                                                                                                          |
| Homepage plan cards and `/pricing` page, both cycles                | Fixed                                             | `marketing/plans.ts` `PLANS` (five) reads `ALL_PLAN_DEFINITIONS`; `PlanCard` renders Free "AED 0", paid price per cycle with the annual total and "per year", Practice "Custom quote" and no figure           | needs a visual check on a real phone and desktop (not run here)                                                                               |
| Signed-in subscription page                                         | Fixed (paid tiers), partial (Free/Practice cards) | `Subscription.tsx` iterates `PAID_PLANS`; the status card shows "Free" and its 20-invoice explanation                                                                                                         | no Free/Practice cards in the signed-in list; Practice contact is via `/pricing`                                                              |
| Sandbox checkout per tier and cycle                                 | Covered by mocks only                             | `PLAN_PRICE_MAP` has exactly starter/professional/enterprise x monthly/yearly (`tests/unit/wq7-stripe-plan-map.test.ts`); checkout refuses `practice` and `free`                                              | **Needs a real Stripe test-mode run**: create the six prices with the amounts above, run checkout, webhook, receipt, renewal, cancel for each |
| Registration to selected plan                                       | Pass                                              | `step4-signup-plan.test.ts` (register each plan x cycle stored)                                                                                                                                               | none                                                                                                                                          |
| Starter annual visible again after email verification               | Fixed                                             | `POST /api/auth/verify-email` returns `chosenPlan`; `VerifyEmailState` renders it; `tests/db/a1-signup-plan-verify.test.ts`                                                                                   | the choice is not shown if the link is opened on a device with no stored choice (shown only when the user has one)                            |
| Webhook / receipt / renewal / downgrade trace                       | Pass with change                                  | cancel (`customer.subscription.deleted`) writes plan `free` with Free limits (was no-plan limits); receipts via `recordPaidSubscriptionInvoice` unchanged                                                     | downgrade now lands on Free, not a lock; real-Stripe verification outstanding                                                                 |
| 20th Free invoice allowed, 21st refused                             | Fixed                                             | `a1-invoice-allowance.test.ts`                                                                                                                                                                                | none                                                                                                                                          |
| Duplicate retry of the 20th                                         | Fixed                                             | same file (same key returns the same invoice; other key is the 21st)                                                                                                                                          | clients should send `Idempotency-Key` on create                                                                                               |
| Concurrent creates at 19                                            | Fixed, unverified here                            | advisory-lock design; test `two concurrent creates at 19` skips on PGlite (`ctx.skip(!h.concurrencySupported)`)                                                                                               | **runs only on real Postgres (CI)**                                                                                                           |
| All five packages expose e-invoicing                                | Fixed                                             | feature `einvoicing` (min plan free); gate rules for `invoices/*/generate-einvoice`, `invoices/*/einvoice/**`, `companies/*/einvoicing/**`; matrix row on `/pricing`                                          | none                                                                                                                                          |
| Free user can prepare permitted XML                                 | Fixed server side                                 | test: Free company validates and generates (not 402/403)                                                                                                                                                      | **mobile and desktop widths not checked in a browser**; `EInvoiceSheet` has no plan gate in code                                              |
| Unknown live activation gives an actionable state                   | Fixed                                             | `activationFor()` in `server/services/einvoice/readiness.ts`, `readiness.activation`, card block with CTA, en+ar copy; unit tests                                                                             | none                                                                                                                                          |
| No pricing URL / query parameter / practice purchase expands access | Pass, tests added                                 | sign-up reader ignores `practice`/`free`/garbage; `chosenPlanBody` and register reject them; strict bodies reject role/company smuggling; only an NR admin can set `practice`, it adds no `company_users` row | none                                                                                                                                          |

## Known gaps and follow-ups

- Client lock components (`TrialAccessGate`, `PlanLockBanner`, `useReadOnlyPlanCta`, `plan-state`)
  are now inert (the API no longer sends `trialLocked`; `isReadOnly` is false). Remove in a cleanup.
- `ensureFreeSubscription` still writes legacy `max_invoices` columns on the row; the gate reads the
  plan module, not those columns.
- Stripe: the Free downgrade stores `plan_id = 'free'`; Stripe prices for Practice are intentionally absent.

## Verification run (local, one vitest at a time)

- Unit: `a1-entitlement-contract`, `a1-invoice-quota-and-activation`, `s5-plan-gates`, `billing-enforcement`,
  `commercial-plan-matrix`, `trial-pricing`, `marketing-pricing-faq`, `product-rules-guard`,
  `no-free-plan-copy`, `trial-copy-caps`, `step4-plan-states`, `step4-subscription-admin`,
  `wp-b-public-auth-onboarding`, `public-launch-surface`, `page-source-guards`: all pass.
- DB (PGlite fallback, no Postgres on this machine): `a1-invoice-allowance` (13 pass, 1 skipped: the
  concurrency test), `a1-signup-plan-verify`, `trial-readonly-writes`, `wq7-commercial-onboarding`,
  `step4-signup-plan`, `staging-audit-batch-a`, `firm-gated-surfaces`, `commercial-api-webhooks`,
  `s5-platform`, `stripe-checkout-reservation`, `route-matrix`: pass.
  `payroll-runs` R09-05 (PGlite returns 23001 for a RESTRICT violation) and R09-19 (500 in payroll
  calculate) fail identically on the base branch; they are not caused by this work.
- `npm run check` (tsc, contract, guards, i18n ratchet): pass. eslint (0 warnings) and prettier on changed files: pass.

## Not verified here

- Real Stripe test mode: six prices (3 plans x 2 cycles) at 49/129/299 and 468/1,188/2,988 AED, checkout,
  webhook, receipt, renewal, cancel to Free.
- The concurrency test on real Postgres (CI runs it).
- Mobile and desktop widths of the pricing page (five cards) and the e-invoice preparation screen in a browser.
