# Muhasib design review

30 November 2026 • Production baseline `1222067a`

## The buying decision

A UAE owner can open Muhasib's sample workspace before registration, inspect a bilingual invoice, review a suggested bank CSV match, and see how the VAT 201 workpaper presents the result. An accountant evaluating the same software can explore its client workspace and review queue. The homepage now places the sample alongside the trial and gives the live preview room beside the headline on wide screens. On phones the reading order moves from the proposition to the actions to the preview.

## Competitor evidence and design decisions

These observations cover public buying experiences. Each link points to the vendor's description of its offering. Authenticated competitor functionality and customer preference were outside this comparison.

| Product | What the buyer can see | Implication for Muhasib |
| --- | --- | --- |
| [Wafeq](https://www.wafeq.com/en-ae) | Provider accreditation, e-invoicing deadlines and a trial appear together at the top of the page. | Keep the provider handoff explicit. Direct buyers to a concrete invoice workflow. Wafeq also leads with UAE compliance. |
| [Zoho Books UAE](https://www.zoho.com/ae/books/) | The product navigation connects compliance, reporting, banking and mobile accounting. Its UAE site offers a product demo. | Let a buyer reach a short, coherent UAE workflow directly from the homepage. The demo must work well in both reading directions. |
| [mazeed](https://mazeed.com/accounting/) | Software, expert services and free calculators have distinct navigation paths. | Keep the actions for exploring software, signing up and speaking with a person individually recognizable. |
| [Watin](https://watin.ae/partners) | A practice buyer sees a shared client queue, consent-based access and role controls before signup. | Preserve client context and expose account controls in the portal. The sample firm workflow is a stronger demonstration than a generic feature list. |
| [WisoBooks](https://www.wisobooks.com/guides/best-accounting-software-uae) | Its own comparison guide organizes the decision around UAE tax, inventory and price. | Let buyers inspect translated feature rows and the applicable billing period while comparing plans. |
| [Xero UAE](https://www.xero.com/ae/) | Actions such as invoicing, paying bills and reconciliation anchor the feature navigation. | Use an actual invoice, match candidate and tax workpaper as examples in the sample workspace. |
| [TallyPrime](https://tallysolutions.com/mena/tally-prime/) | The regional product combines inventory, reports and bilingual invoicing. | Give financial amounts space and keep readable document identifiers in Arabic layouts. Bilingual invoicing alone offers limited differentiation. |
| [Odoo](https://www.odoo.com/documentation/master/applications/finance/fiscal_localizations/united_arab_emirates.html) | UAE localization is documented as part of an extensible finance system. | Make common owner and accountant tasks easy to find from the shared navigation. |
| [QuickBooks UAE](https://quickbooks.intuit.com/ae/e-invoicing/) | A dedicated UAE page labels its e-invoicing rollout status and explains the expected workflow. | Tie public language about readiness and exchange to the stage the user can actually complete. |
| [Finanshels](https://finanshels.com/) | Its accounting, tax, payroll and reporting offer emphasizes the finance professionals who carry out the work. | Keep the service enquiry visible for buyers who want human assistance. |
| [ClearTax UAE](https://www.cleartax.com/ae/e-invoicing-integration) | It offers e-invoicing alongside an existing ERP or POS. | Show the broader books-to-VAT workflow that a business gains from using Muhasib. |
| [Nomod](https://nomod.com/docs/account/set-up-account) | Payment links and invoices give buyers a focused first use case. | Give the buyer a direct entry into the invoice example, with readable statuses and totals. |
| [Qoyod](https://www.qoyod.com/en/knowledge-base/how-to-migrate-your-data-from-an-old-accounting-program-to-q/) | Its migration instructions explain how to move data from existing accounting software. | Retain direct access to Muhasib's migration guides and opening-balance checks. |
| [Maaliya](https://www.maaliya.ae/pricing) | Its pricing page lets a buyer choose software alone or a service that includes bookkeeping. | Give owners a sample workspace to explore independently, with a separate demo request for those who want help. |

## Mobile buying journey

On the deployed homepage at 320 × 640, the trial button began 681 px from the top in English and 755 px in Arabic. The revised hero groups the trial and sample workspace together. The tour and demo request follow as text links. Both primary actions must fit in the first 640 px in both languages. The product tour now comes before the savings calculator so buyers can try the workflow before estimating its value.

## Review coverage

- Shared public layout, homepage, pricing comparison, sample workspace, registration and recovery.
- Signed-in shell, dashboards, portal navigation, ledger balances, recurring invoice entry and billing documents.
- Shared controls for focus, wrapping, scroll containment and right-to-left alignment.
- The tour tabs wrap to reveal all five tasks on tablet screens. The corporate-tax estimator accepts Arabic-Indic input using the same amount parser as the VAT calculator.
- Automated homepage geometry at 320, 390, 768, 1190, 1191, 1200 and 1440 CSS pixels in English and Arabic, alongside the existing marketing route and accessibility crawl.
- Locale-specific regression tests for monthly and annual prices on the public comparison matrix.

The Muhasib subscription cards and feature matrix use the application plan catalog. This review establishes design changes and testable behavior. A comparative preference ranking would require representative owners and accountants to complete the same tasks across products.
