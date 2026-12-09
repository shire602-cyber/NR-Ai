# UAE e-invoicing roadmap

Round 6 · 5 December 2026 · reviewed integration commit `9611b0fb757978707631085b8a31e6b250439fb1`

| Rank | Customer outcome and release gate | Evidence |
| --- | --- | --- |
| 1 | Complete a sandbox invoice and credit-note round trip against PINT AE 1.0.5. Record transport and recipient outcomes, then exercise the transitional endpoints before January activation. | [#477](https://github.com/shire602-cyber/NR-Ai/issues/477), [#500](https://github.com/shire602-cyber/NR-Ai/issues/500) |
| 2 | Exclude qualifying VAT-group transactions using effective-dated membership on the invoice date. Verify the production send decision and report agree before January. | [#478](https://github.com/shire602-cyber/NR-Ai/issues/478) |
| 3 | Keep aged submissions visible and the queue moving through large spikes. Measure drain time, tenant fairness and duplicate handoffs locally before committing capacity to launch customers. | [#822](https://github.com/shire602-cyber/NR-Ai/issues/822) |
| 4 | Protect the invoice-to-ledger and VAT 201 tie-out and require a PostgreSQL duplicate-handoff regression in the January release checks. Both fixes are closed. | [#503](https://github.com/shire602-cyber/NR-Ai/issues/503), [#504](https://github.com/shire602-cyber/NR-Ai/issues/504) |
| 5 | Show a recoverable bilingual readiness error so advisers can finish setup before the March appointment deadline. | [#626](https://github.com/shire602-cyber/NR-Ai/issues/626) |
| 6 | Give high-volume teams clear document count and commercial terms before they commit their next cohort. | [#748](https://github.com/shire602-cyber/NR-Ai/issues/748) |
| 7 | Let firms queue validated outbound documents in bulk and track per-invoice results after the queue capacity gate is met. | [#746](https://github.com/shire602-cyber/NR-Ai/issues/746) |
| 8 | Let purchasing teams review and approve inbound vendor credits with clear invoice links ahead of July. | [#749](https://github.com/shire602-cyber/NR-Ai/issues/749) |
| 9 | Cover self-billing in the full validation, provider and accounting workflow for customers who use that arrangement. | [#747](https://github.com/shire602-cyber/NR-Ai/issues/747) |
| 10 | Demonstrate the supported principal and beneficiary workflows with documented fixtures before October onboarding. Both local fixes are closed. | [#501](https://github.com/shire602-cyber/NR-Ai/issues/501), [#502](https://github.com/shire602-cyber/NR-Ai/issues/502) |

## Regulatory calendar through 5 December 2027

| Date | UAE milestone | Muhasib release gate |
| --- | --- | --- |
| 1 Jan 2027 | Go-live for in-scope persons with annual revenue of at least AED 50 million. The temporary 24-month exclusion for qualifying same-VAT-group transactions takes effect. | Sandbox evidence, membership checks, queue and accounting regression gates for the first wave. |
| 31 Mar 2027 | ASP appointment deadline for in-scope persons below AED 50 million and covered government entities. | Bilingual onboarding and a visible recovery path when readiness checks fail. |
| 1 Jul 2027 | Go-live for in-scope persons below AED 50 million. | Bulk operations, volume visibility and review of inbound vendor credits. Demonstrate self-billing for affected accounts. |
| 1 Oct 2027 | Go-live for covered government entities. | Demonstrate government routing and principal and beneficiary scenarios before onboarding. |

Sources read 5 December 2026. [MoF Decision 66 amending Decision 244](https://mof.gov.ae/wp-content/uploads/2026/05/Ministerial-Resolution-No.-66-of-2026-Amending-Certain-Provisions-of-Ministerial-Resolution-No.-244-of-2025-Regarding-the-Implementation-of-the-Electronic-Invoicing-System-En-20260514.pdf#page=1), [FTA deadline confirmation](https://tax.gov.ae/en/media.centre/news/federal.tax.authority.calls.on.persons.subject.to.einvoicing.to.comply.wit.the.prescribed.legal.deadlines.and.avoid.administrative.penalties.aspx), [Decision 244](https://tax.gov.ae/datafolder/Files/Legislation/2025/Ministerial%20Decision%20No.%20244%20of%202025%20on%20The%20Implementation%20of%20the%20Electronic%20Invoicing%20System.pdf#page=3), [MoF electronic invoicing guidelines](https://mof.gov.ae/wp-content/uploads/2026/10/UAE-Electronic-Invoicing-Guidelines_En.pdf#page=20), [MoF Decision 197 announcement](https://mof.gov.ae/en/news/ministry-of-finance-amends-electronic-invoicing-regulations-to-ease-the-burden-on-businesses/), [OpenPeppol specification and transition dates](https://peppol.org/documentation/technical-documentation/post-award-documentation).
