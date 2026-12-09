# A1: one entitlement and price contract (audit and decisions)

INTERNAL DOCUMENT. It describes a hidden operational safeguard (the e-invoice document cap) that is
deliberately not shown to customers anywhere. Do not publish it, link it from a public page or copy
its figures into customer-facing text.

Branch `claude/a1-entitlements`. Single price source: `shared/plans.ts` (AGENTS.md rule). The brief
named `shared/billing-plans.ts`; that file does not exist and was not created.

## Owner decisions this work encodes (final)

1. **No Free plan.** Competitors have none. The earlier "trial ends on Free" change was reverted: a
   company past its 14-day trial with no paid plan is **read-only** (reads and exports work, writes
   answer `402 PLAN_REQUIRED`), exactly as decided 2026-11-18 and as on base `183665eb`
   (`server/middleware/trialAccessPolicy.ts`, `refuseExpiredTrial`, `trialLocked` in the subscription
   API, the Stripe cancel behaviour, banners, emails and copy). The stored `subscriptions.plan_id`
   `"free"` stays the internal "no paid plan" marker (`NO_PLAN_ID`); nothing is marketed as free.
   The 20-invoice Free allowance is gone; the invoice-quota machinery remains only for the limit
   base already defined for a paid tier (Starter: 200 a month).
2. **Prices** (AED, **excluding VAT**), `shared/plans.ts`:

   | Plan         | Monthly      | Yearly (explicit total)  |
   | ------------ | ------------ | ------------------------ |
   | Starter      | 55           | 680                      |
   | Professional | 95           | 950                      |
   | Enterprise   | 165          | 1,950                    |
   | Practice     | Custom quote | Custom quote (no figure) |
   | Managed      | from 499     | not offered              |
   | E-invoicing  | not offered  | 990 per company          |

   **Resolved 2026-12-09: the owner set Starter yearly to 660 (12 x 55); the figures below record the original 680 audit.**
   **Open question for the owner: Starter yearly (680) is AED 20 MORE than twelve monthly payments
   (12 x 55 = 660).** It was implemented as specified and pinned in `tests/unit/a1-entitlement-contract.test.ts`.
   The pricing card for Starter on the yearly cycle states "Billed yearly: AED 680 a year" and claims
   no saving (`marketing.prBilledYearly`); Professional (saves 190) and Enterprise (saves 30) show
   their saving. If 680 was meant to be lower (for example 580), change `PLAN_YEARLY_PRICES.starter`
   and the pinned figure; nothing else needs editing.
   The homepage comparison and savings calculator add 5% VAT to Muhasib's figures so they stay
   like-for-like with the competitors' VAT-inclusive prices.

3. **E-invoicing package** (`EINVOICE_PLAN_ID = "einvoice"`): AED 990 per company per year, annual
   only, excl. VAT, for companies that keep their existing accounting software. Marketed as
   **unlimited e-invoices**; no customer-facing surface (page, compare API, copy, email, error,
   Arabic or English) states a document number. See "Internal cap" below. Stripe: annual price
   only, env `STRIPE_PRICE_EINVOICE_YEARLY`.
4. **E-invoicing remains in Starter, Professional, Enterprise, Practice and Managed.** Feature
   `einvoicing` (min plan Starter) and `einvoiceCore`.
5. **Public pages never name e-invoicing providers** (`tests/unit/wp-b-public-auth-onboarding.test.ts`
   asserts the pricing page has no A-Cube/Complyance).
6. **Managed** (`MANAGED_PLAN_ID = "managed"`, en "Muhasib + Finance Team", ar "محاسب + الفريق المالي"):
   the software plus NR's finance team doing the bookkeeping and VAT / corporate-tax filing.
   From AED 499 a month excl. VAT. Assisted sale like Practice: no checkout; the card's CTA is the
   existing quote/enquiry path (`planContactHref`). Includes everything in Enterprise plus
   e-invoicing (same features and limits as Enterprise). Shown on the compare API, homepage,
   `/pricing` and the signed-in subscription page as a contact-us card. Requesting or buying it
   grants no access: only an NR admin (`PUT /api/admin/companies/:id/plan`) or a verified checkout
   changes the stored plan, and it adds no `company_users` row, role or firm access.

## The gating list (what each package may do)

Feature flags (`shared/plans.ts` `PLAN_FEATURES`); `FEATURE_MIN_PLAN` for the linear tiers and an
explicit set for the E-invoicing package (`EINVOICE_PACKAGE_FEATURES`).

- **Starter, Professional, Enterprise, Practice, Managed:** the tier matrix as before
  (`bookkeeping` and all differentiated modules), plus `einvoicing` and `einvoiceCore`. Practice and
  Managed carry exactly Enterprise's features and limits.
- **E-invoicing package:** only `einvoicing` and `einvoiceCore`.
  - **Allowed (write routes):**
    - `invoices/*/generate-einvoice`, `invoices/*/einvoice/**` (validate, submit, resubmit, cancel,
      status), `companies/*/einvoicing/**` (settings, provider, identity, inbound review/poll,
      archive, readiness), `companies/*/einvoice/**` (partner onboarding);
    - customers `companies/*/customer-contacts/**`, suppliers `companies/*/vendors/**`, items
      `companies/*/products/**`;
    - sales documents `companies/*/invoices/**` and `invoices/*`, `companies/*/credit-notes/**`,
      `companies/*/debit-notes/**` (and the row routes `invoices/**`, `credit-notes/**`, `products/**`).
  - **Inbound** receipt (webhook and poll) is a provider callback, never plan-gated, and creates the
    supplier draft bill through the bills service; the package has no manual bills screen.
  - **Refused with `403 TIER_LOCKED`:** every other core accounting module (bills, receipts, journal,
    accounts, bank accounts and reconciliation, VAT returns and workpapers, inventory, quotes,
    recurring bills, imports, documents vault, FX revaluations ...), payroll, fixed assets, budgets,
    cost centres, purchase orders, expense claims, month-end, corporate tax, AI assistant, bulk
    operations, customer portal, API access, webhooks.
  - **Reads and exports always work**; limits: one company, no receipts, no AI credits, 2 GB storage
    (`EINVOICE_LIMITS`, owner may revise).
  - The client mirrors this: `accountingFeatureForRoute` makes the forms of accounting pages
    read-only for a plan without `bookkeeping`.
- The route table is `PLAN_FEATURE_RULES` in `server/middleware/featureGate.ts`; modules in
  `EINVOICE_CORE_COMPANY_MODULES` / `EINVOICE_CORE_ROW_MODULES` (`shared/plan-gates.ts`) map to
  `einvoiceCore`, the rest of the core lists to `bookkeeping`.

## Counting rule and the internal cap (hidden from customers)

Implementation: `server/services/billing/einvoice-allowance.ts`.

- **Unit:** one document = one invoice, credit note or debit note, **sent or received**. The unit is
  the document (the outbound invoice row id, the inbound document row id), not the request, so a
  retry, a resubmission after rejection or a duplicate inbound delivery counts once (idempotent
  marker rows).
- **Cap:** `INTERNAL_DOCUMENTS_PER_YEAR = 2000` per subscription year, in code only (never in
  `shared/plans.ts`, any API or any copy). The subscription year runs from the day the package was
  first activated (anchor row; set when an admin assigns the package or at the first count).
  Unused documents carry over to the next year; a year that went over carries nothing. There is no
  overage charge and no automatic purchase.
- **At the cap, outbound** (`enqueueEInvoiceSubmission`, the one place an outbound document is
  queued) is **held**: `409 EINVOICE_ON_HOLD`, neutral message "Your e-invoicing needs attention.
  Our team will contact you." (en and ar, no numbers). NR admins get an in-app notification (once
  per company per day).
- **At the cap, inbound** (`processInboundEInvoice`) is **never dropped**: it is received, stored,
  marked over the cap (internal marker `over:<id>`, not returned by any tenant API) and NR admins are
  notified once per document.
- **Storage, no migration:** `usage_counters` rows under reserved periods `einv-y<k>`, `einv-doc`,
  `einv-anchor`, `einv-cap` (full layout in the module header). Every claim takes a per-company
  advisory lock and writes inside the caller's transaction, so concurrent documents cannot both take
  the last slot and a rollback un-counts. Metering applies only to a company whose stored plan is
  `einvoice` and active; the hold follows `billingEnforced()` like every plan gate (counting does not).
- **No tenant or public API shows it:** `GET /api/billing/plans` and the subscription and usage
  endpoints carry no document figure (`tests/db/a1-einvoice-package.test.ts` scans them).

### NR-admin unblock and refund procedure

1. Look up the company: `GET /api/admin/companies/:companyId/einvoice-cap` (admin only) returns the
   year, the per-year cap, the documents used and the carry-over.
2. Raise or lift: `PUT /api/admin/companies/:companyId/einvoice-cap` with
   `{ "perYear": 5000, "reason": "..." }`, `{ "lift": true, "reason": "..." }` or
   `{ "perYear": null, "reason": "..." }` (restore the default). The reason (5 to 500 characters) is
   mandatory; the change is audited as `billing.einvoice_cap_set` with the actor, the previous and
   the new value and the reason. Held outbound documents are re-submitted by the customer (or by the
   NR admin) after the cap is raised; nothing is dropped, so no data repair is needed.
3. Refund: there is no automatic charge for extra volume, so there is nothing to refund
   automatically. If the customer was charged for the package and asks to cancel, cancel the Stripe
   subscription in the Stripe dashboard (the `customer.subscription.deleted` webhook moves the
   company to the post-trial read-only state) and refund through Stripe; record it in the audit note.
   A decision to refund is the owner's.

## What counts as an invoice against the Starter allowance (one rule)

`server/services/billing/invoice-quota.ts`: a row in `invoices` with `invoice_type = 'invoice'`,
`source <> 'import'`, created in the current **Dubai calendar month** (UTC+4, no DST). Drafts, issued,
paid and voided invoices, cash sales, recurring invoices, quote conversions and API/connector drafts
count; credit notes, debit notes, imports and last month's invoices do not. Deleting a draft frees
its slot. Only limits the base already defined apply: Starter 200; trial, Professional, Enterprise,
Practice, Managed and the E-invoicing package are unlimited here. A company past its trial with no
plan is refused with `402 PLAN_REQUIRED`, the same as at the route lock (background paths included).

Enforcement: `claimInvoiceSlot(tx, companyId, {idempotencyKey})` inside the transaction that inserts
the invoice (`createInvoiceDraft`, quote conversion, cash sale, connector drafts, recurring
generation), under `pg_advisory_xact_lock`, refusing with `402 INVOICE_LIMIT_REACHED`. A retried
`POST companies/*/invoices` with the same `Idempotency-Key` returns the same invoice (stored as a
`usage_counters` row under the reserved period `idem`, pruned after 72 hours). The route-level
reserve-then-release meter for invoices was removed (it was bypassed by every other creation path).

## Acceptance audit

| Item                                                                                                                            | Status             | Evidence                                                                                                                                                     | Gap / follow-up                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Price parity: compare API, homepage, `/pricing`, signed-in page, Stripe map, every tier and cycle incl. E-invoicing and Managed | Pass               | `tests/unit/a1-entitlement-contract.test.ts`, `trial-pricing`, `marketing-pricing-faq`, `wq7-stripe-plan-map`, `tests/db/a1-invoice-allowance.test.ts` (API) | Browser check of the six-card layouts on phone and desktop not run here                                                                                                                             |
| Post-trial read-only lock restored                                                                                              | Pass               | `tests/db/trial-readonly-writes.test.ts` (base), `a1-invoice-allowance.test.ts` (PLAN_REQUIRED), `billing-enforcement`, `step4-plan-states`                  | none                                                                                                                                                                                                |
| Starter yearly total vs 12 x monthly                                                                                            | **Owner question** | 680 vs 660, see decision 2                                                                                                                                   | Confirm or correct the figure                                                                                                                                                                       |
| 2,000th outbound document allowed, 2,001st held                                                                                 | Pass               | `tests/db/a1-einvoice-package.test.ts`                                                                                                                       | Concurrency case runs only on real Postgres (CI)                                                                                                                                                    |
| Retry / resubmission does not double count; duplicate inbound once                                                              | Pass               | same file                                                                                                                                                    | none                                                                                                                                                                                                |
| Inbound over the cap stored, flagged, admins notified                                                                           | Pass               | same file                                                                                                                                                    | Inbound validation may be unavailable on PGlite; the count happens before validation                                                                                                                |
| Carry-over to the next year                                                                                                     | Pass               | `a1-einvoice-package.test.ts`, `a1-einvoice-allowance.test.ts` (pure)                                                                                        | A year with no activity before the first count loses its carry unless the anchor was set at activation (admin assignment sets it; a Stripe checkout does not yet call `anchorEInvoiceSubscription`) |
| Accounting modules refused for the package                                                                                      | Pass               | `a1-einvoice-package.test.ts`, contract test (gate table)                                                                                                    | none                                                                                                                                                                                                |
| No URL / query parameter / purchase grants a plan or access                                                                     | Pass               | contract test (sign-up reader, OAuth path reader), `a1-signup-plan-verify.test.ts` (register, checkout, admin-only assignment, no `company_users` row)       | none                                                                                                                                                                                                |
| Plan survives email verification                                                                                                | Pass               | `POST /api/auth/verify-email` returns `chosenPlan`; `tests/db/a1-signup-plan-verify.test.ts`                                                                 | not shown if the link is opened where no choice is stored                                                                                                                                           |
| E-invoicing activation state                                                                                                    | Pass               | `activationFor()` in `server/services/einvoice/readiness.ts`; card block; en+ar                                                                              | none                                                                                                                                                                                                |

## Needs a real Stripe test-mode run (not done here; test mode only, no keys used)

Create these **test-mode** prices (AED, excl. VAT; tax behaviour exclusive) and set the env vars:

| Env var                             | Amount (AED) | Interval |
| ----------------------------------- | ------------ | -------- |
| `STRIPE_PRICE_STARTER_MONTHLY`      | 55           | month    |
| `STRIPE_PRICE_STARTER_YEARLY`       | 680          | year     |
| `STRIPE_PRICE_PROFESSIONAL_MONTHLY` | 95           | month    |
| `STRIPE_PRICE_PROFESSIONAL_YEARLY`  | 950          | year     |
| `STRIPE_PRICE_ENTERPRISE_MONTHLY`   | 165          | month    |
| `STRIPE_PRICE_ENTERPRISE_YEARLY`    | 1950         | year     |
| `STRIPE_PRICE_EINVOICE_YEARLY`      | 990          | year     |

Then run checkout, webhook, receipt, renewal and cancel for each, including the E-invoicing package
(which must also check that the `customer.subscription.created` webhook stores `plan_id = einvoice`,
and that a monthly checkout for it is refused). Managed and Practice have no Stripe price by design.

## Known gaps and follow-ups

- Stripe checkout for the E-invoicing package is wired on the API (`POST .../billing/checkout`,
  yearly only) but the signed-in page offers it as a contact-us card; add a checkout button when
  the owner approves the live price.
- The Stripe webhook does not call `anchorEInvoiceSubscription`; the anchor is created at the first
  counted document from `subscriptions.current_period_start`.
- `ensureFreeSubscription` still writes the legacy `plan_id = 'free'` row (the internal no-plan
  marker); renaming it would need a migration and is out of scope.
- The reverted work (Free entitlement state, Free copy) was removed rather than left inert.

## Verification run

See the PR body and the final report for the commands and results.
