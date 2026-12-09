# E-invoicing product and UX audit

## Round 4 · 3 December 2026

Integration revision `9d89f25832b3e5887393d698510d61c4e7c9ad8d`. Browser testing used the built client, local synthetic companies and accounts, disposable PostgreSQL 17, and the repository’s loopback provider fixture. No live messages went to a provider, EmaraTax or the FTA.

### Journeys

| Journey | Observed result |
| --- | --- |
| SME owner and firm preparer, 360 px and 1440 px, English and Arabic | The client journey passed 1,432 of 1,432 assertions. It exercised the seller identity and provider settings, firm Open books, missing buyer details, XML download, status and history, appointment request and approver link lifecycle. Bilingual approval e-mail content stayed in the local outbox. |
| SME dashboard and receiving/reporting entry points, 360 px | The populated dashboard showed the readiness card and the standard-cohort countdown to 1 July 2027 in both locales. The unconfigured receiving section and Reports entry rendered without horizontal overflow. |
| Validation and navigation | From the invoice list, two clicks opened the action menu and surfaced the missing buyer endpoint/address issues. Each issue linked to the buyer’s contact. One click on the ready invoice’s status cell opened the sheet and a second opened history. From the appointment selection, choose the provider, choose another approver and create the link after entering their details. The approver confirmation took one click on the fixture page. |
| Issuing, delivery and rejection with the loopback provider | English and Arabic displayed queued, sent, received and accepted outcomes. The ready invoice flow used Send and two manual status refreshes to reach the simulated accepted state. The rejection reason, history, original environment and legacy tracking/refusal recovery were exercised. Recipient portals showed complete status labels at 360 px. The fixture forces provider state transitions, so it cannot provide a live time-to-acceptance measurement. |
| Receiving supplier e-invoices | The unconfigured receive state was inspected in both languages. Eleven PostgreSQL fixture tests passed for inbound ingestion and review, including draft-bill creation. A live provider delivery was not exercised. |
| Mobile and accessibility | No serious or critical axe violations in the 84 signed-in checks that invoke axe or in the four public-hub viewport/language combinations. The signed-in tests checked Arabic direction and text on the audited screens and selected 44 px controls. A full manual accessibility audit and a real provider onboarding were outside this run. |

### Readiness and public claims

The 360 px dashboard showed the standard-cohort countdown in English and Arabic with HTTP 200. A synthetic HTTP 503 from the readiness endpoint removed the entire card and showed no relevant alert in both locales. [Issue #626](https://github.com/shire602-cyber/NR-Ai/issues/626)

The public e-invoicing hub had zero document-level horizontal overflow in English and Arabic at both widths. It displayed 30 October 2026 and 1 January 2027 for the large cohort, 31 March and 1 July 2027 for the standard cohort, and 31 March and 1 October 2027 for in-scope government entities. The statutory appointment date for the large cohort agrees with Decision 66. The rendered hub showed no provider names, WhatsApp or Saudi references in the sampled views. The Ministry of Finance scope and penalties references were checked on 3 December 2026. [Decision 66 of 2026](https://mof.gov.ae/wp-content/uploads/2026/05/Ministerial-Resolution-No.-66-of-2026-Amending-Certain-Provisions-of-Ministerial-Resolution-No.-244-of-2025-Regarding-the-Implementation-of-the-Electronic-Invoicing-System-En-20260514.pdf#page=1) · [Decision 244 of 2025](https://mof.gov.ae/wp-content/uploads/2025/09/Ministerial-Decision-No.-244-of-2025-on-the-Implementation-of-the-Electronic-Invoicing-System.pdf#page=2) · [Scope amendment](https://mof.gov.ae/en/news/ministry-of-finance-amends-electronic-invoicing-regulations-to-ease-the-burden-on-businesses/) · [Updated penalties](https://mof.gov.ae/en/news/mof-announces-updated-administrative-penalties-related-to-the-uae-einvoicing-system-to-enhance-clarity-and-support-business-compliance/)

### Retest of prior findings

A separate run passed 52 focused unit tests and 60 PostgreSQL tests. It verified the two predefined endpoints on [#500](https://github.com/shire602-cyber/NR-Ai/issues/500), disclosed-agent and free-trade-zone fields for invoice and credit notes on [#501](https://github.com/shire602-cyber/NR-Ai/issues/501) and [#502](https://github.com/shire602-cyber/NR-Ai/issues/502), the claimed-handoff void test on [#503](https://github.com/shire602-cyber/NR-Ai/issues/503), and the new-issuance FX tie-out to 3,416 fils across XML, GL and VAT 201 on [#504](https://github.com/shire602-cyber/NR-Ai/issues/504). The disposable Windows test runner substituted the direct Node/tsx equivalent for its `npx` migration subprocess. [#478](https://github.com/shire602-cyber/NR-Ai/issues/478) remains open because the production reporting path still has no verified intra-group membership input.
