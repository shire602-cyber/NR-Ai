# UAE e-invoicing validation results

## Round 2 · 2 December 2026

Integration revision `4777630bf4606695a5812f97dd390d466c5046a8`. Synthetic fixtures and a temporary checkout were used throughout. There were no live provider calls. Regulatory and technical references below were read on 2 December 2026 in Dubai.

The [official OpenPeppol PINT AE Billing 1.0.5 ZIP](https://docs.peppol.eu/poac/ae/v1.0.5/pint-ae/resources.zip) had SHA-256 `93197ec3f64e644a71ca0753e830a99f859054797d149556970e1e1c1741fbb9`. The standard invoice and credit note folders contain identical XSLTs. Both were compiled with Saxonica xslt3 2.7.0. The downloaded sources differ in bytes from the vendored files. Both validator sets agreed on fatal-rule outcomes for this matrix. The local check also ran UBL XSD and the application rule layer. OpenPeppol lists mandatory use from 3 December 2026. [Release schedule](https://peppol.org/documentation/technical-documentation/post-award-documentation)

### Fixture results

| Fixture | Result |
| --- | --- |
| Eight repository baseline documents | Local and official validation passed for standard, zero-rated export, exempt with standard-rate line, out of scope, reverse charge, linked credit, foreign currency with AED tax and debit note. |
| Two documents from `buildSampleDocument` | Standard and linked credit passed both layers. |
| Four-decimal quantity, line and document discounts | Passed. Quantity 1.3333 with adjusted fixture totals produced AED 1,376.65 net and AED 68.83 VAT. |
| Mixed standard and reverse charge with document discount | Passed. AED 25,150.00 net and AED 9.98 VAT. |
| Partial linked credit, fully prepaid at issue, deemed supply and continuous supply flags | Passed both layers. These flag fixtures check XML output, with no claim about workflow availability or transaction eligibility. |
| Business-to-government buyer and B2C generator-only control | Passed XML. Cash-sale DB tests covered application applicability and buyer remediation. XML validity alone does not establish an obligation to send. |
| Domestic unregistered buyer with a configured endpoint | Passed both layers. |
| Negative quantity on a standard invoice | Data gate returns `EINVOICE_LINE_QUANTITY_INVALID`. The direct generator output passed XSD and both Schematrons. This fixture bypassed the storage and posting path. |
| Free trade zone flag | Fatal `ibr-007-ae`. `<cbc:ProfileExecutionID>10000000</cbc:ProfileExecutionID>` was emitted with no beneficiary party. [#502](https://github.com/shire602-cyber/NR-Ai/issues/502) |
| Disclosed agent flag | Fatal `ibr-137-ae` and `ibr-176-ae`. `<cbc:ProfileExecutionID>00000100</cbc:ProfileExecutionID>` was emitted without a distinct principal identifier. [#501](https://github.com/shire602-cyber/NR-Ai/issues/501) |
| Buyer lacks a Peppol endpoint | Domestic fixture fails `ibr-080`. Export fails `ibr-080` and `ibr-149-ae`. Both are blocked by `EINVOICE_BUYER_ENDPOINT_MISSING`. |
| Official transitional endpoint entered | Export XML with `<cbc:EndpointID schemeID="0235">9900000099</cbc:EndpointID>` passes both Schematrons, but preflight rejects it. Preflight also rejects `0235:9900000098`, and the domestic fixture without a buyer identifier or VAT identifier fails `ibr-135-ae`. [#500](https://github.com/shire602-cyber/NR-Ai/issues/500) |

In total, 21 of 26 documents passed the official billing Schematrons. Two of those 21 were blocked by application data checks. Every fatal result reproduced on the second run. The relevant requirements are in the [OpenPeppol AE rule list](https://docs.peppol.eu/poac/ae/v1.0.5/pint-ae/trn-invoice/rule/PINT-jurisdiction-aligned-rules/) and [MoF guidelines §§10.2.2 and 10.4](https://mof.gov.ae/wp-content/uploads/2026/10/UAE-Electronic-Invoicing-Guidelines_En.pdf#page=25).

Document-level and line-level charges, partial prepayment, self-billing, and designated-zone-specific accounting and VAT treatment remain unverified. The fully prepaid fixture uses the generator’s paid-at-issue option. The standard debit-note fixture is an invoice with a billing reference. The self-billing profile is separate from the standard billing profile used in this run. [OpenPeppol self-billing profile](https://docs.peppol.eu/poac/ae/v1.0.5/pint-ae-sb/)

### Accounting, status and fixes

- The existing mixed-rate USD issue-and-credit scenario tied XML, journal and VAT 201 to the fil when the booked and tax-point rates matched. With USD VAT 930 cents, a booked rate of 3.6725 and a tax-point rate of 3.673, XML reported AED VAT 3,416 fils while GL 2020 and VAT 201 Box 1b and Box 12 reported 3,415 fils. A second local probe called `computeVat201` and confirmed the divergence. [#504](https://github.com/shire602-cyber/NR-Ai/issues/504) · [FTA-published VAT Decree-Law, Article 69](https://tax.gov.ae/datafolder/Files/Legislation/Federal%20Decree-Law%20No.%208%20of%202017%20and%20amendments%20-%20For%20Publishing.pdf#page=32)
- Eight focused unit suites passed 127 tests, including submission, acceptance, rejection, scheduled retry, cancellation, resubmit blocking and estimate label selection. English and Arabic estimate and retry strings were checked in source. Browser rendering was out of scope for this run.
- The cash-sale, VAT-to-GL and queue DB selection passed 38 of 39 tests on PGlite. The claimed-handoff void case timed out waiting for a DB connection and repeated when run alone. Real PostgreSQL concurrency remains unverified. [#503](https://github.com/shire602-cyber/NR-Ai/issues/503)
- Closed [#477](https://github.com/shire602-cyber/NR-Ai/issues/477) after verifying the 2026.11 runtime bundle and official fixture outcomes. Closed [#479](https://github.com/shire602-cyber/NR-Ai/issues/479) after verifying the estimate labelling fix. [#478](https://github.com/shire602-cyber/NR-Ai/issues/478) remains open. The new helper passes unit coverage, but the production reporting caller still supplies no verified group membership and the helper has no effective date argument.
