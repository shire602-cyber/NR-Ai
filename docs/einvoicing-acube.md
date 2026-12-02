# UAE e-invoicing through A-Cube (E1)

A-Cube (Platform ACube Technologies LLC) is on the Ministry of Finance register of accredited
e-invoicing service providers, accreditation no. **188961**
([register](https://mof.gov.ae/en/about-us/initiatives/einvoicing/einvoicing-accredited-service-providers-asps/)).
It is Muhasib's Peppol corner 2: it receives our PINT AE UBL, validates it, delivers it to the
buyer's provider and reports the tax data to the FTA. API facts were read from docs.acubeapi.com
(UAE section) on 2026-11-16. **No live A-Cube call has been made yet**: everything below was built
against doc-derived fixtures and must be confirmed in the A-Cube sandbox (see the last section).

## Configuration

Select A-Cube in the company's settings and provision its encrypted login bundle. `ACUBE_ENV`
defaults to `sandbox`. Set `ACUBE_WEBHOOK_BASE_URL` for the callback URL shown in settings. The
company configuration check shows `not_configured` when the local credential bundle is missing.
[Company e-invoicing configuration](einvoicing-company-runtime.md)

## Adapter (`server/services/einvoice/providers/acube.ts`)

| Need                 | Implementation                                                                                                                                                                                                                                                                            |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Auth                 | `POST common.api.acubeapi.com/login {email,password,environment}` → JWT (24 h); cached, refreshed 1 h before `exp`; a 401 triggers one fresh login and one retry; credentials are never logged                                                                                            |
| Submit               | Raw XML with `Content-Type: application/xml`. Invoices use `ACUBE_INVOICE_SUBMIT_PATH` (default `/invoices`). Credit note codes 81, 261 and 381 use `ACUBE_CREDIT_NOTE_SUBMIT_PATH` (default `/credit-notes`). The response `uuid` identifies the document for status and source lookups. |
| Errors               | 422 `violations[]` → rejection reasons (field = `propertyPath`, rule = `code`); 400/404 → rejected; 5xx/408/429/transport → retryable                                                                                                                                                     |
| Status               | `GET /{invoices\|credit-notes}/{id}` distinguishes Peppol handover, recipient receipt and the final Message Level Status (MLS) decision.                                                                                                                                                  |
| FTA reporting        | Required reports remain pending. `GET /{kind}/{id}/tdd` documents retrieval of the tax-data file. Confirmation requires a separate FTA acknowledgment.                                                                                                                                    |
| Inbound              | Page through both incoming collections, then fetch `/{kind}/{id}/source` using the document's collection and preserve the original UTF-8 XML before importing a draft bill.                                                                                                               |
| Legal entities       | `POST /legal-entities {tin}` reserves the TIN. The response `uuid` identifies the entity in `GET /legal-entities/{uuid}`.                                                                                                                                                                 |
| Webhook destinations | Page through `GET /event-destinations`. Create missing event targets with `POST /event-destinations`. Update authentication for a matching target with `PUT /event-destinations/{uuid}`.                                                                                                  |
| Cancel               | none: `capabilities.cancel = false`; a sent invoice is corrected with a credit note                                                                                                                                                                                                       |

## Two-track status

`einvoice_documents` (migration 0116) carries `delivery_status` (draft, validated, queued, sending,
delivered, delivery_failed, rejected) and `reporting_status` (not_required, pending, reported,
report_failed) with their timestamps, `report_by`, `provider_status`, `last_error_code` and the
full history in `einvoice_document_events`. A-Cube reports `processed` at Peppol handover and
`delivered` when the recipient's provider confirms receipt. Both stages remain in flight. The
recipient's MLS yields `accepted` or `rejected` and can arrive before the receipt notification.
[A-Cube invoice lifecycle](https://docs.acubeapi.com/documentation/gov-ae/documents/lifecycle)

- Reporting is required for B2B/B2G invoices (buyer TRN present) unless the company scope is
  `none`; B2C invoices are `not_required`.
- **Report-by estimate.** Muhasib shows an estimated report-by date: 14 calendar days from the
  supply or invoice date, whichever is earlier. It is not the statutory deadline. MD 197/2026 Art 6
  is understood to allow 14 business days from the transaction date; the paragraph number and the
  definition of business day are not verified against the decision text. No invoice is marked
  overdue from the estimate. `EINVOICE_REPORT_WINDOW_DAYS` can only shorten the window (values above
  14 are ignored).
- A statutory calculator will be built only when all three exist: the decision text filed under
  `docs/` with the article quoted; the transaction date wired into the calculation; an owner-named
  UAE public-holiday source.
- A-Cube retries its `sending_failed` and `delivery_failed` attempts. The app keeps polling the
  existing document. An uncertain submission is reconciled using the original source XML.

## Onboarding and gating

`einvoice_legal_entities` holds one row per company/provider/environment: reserved TIN, A-Cube
legal entity id, status (reserved, pending, active, inactive), capabilities, Peppol address
(`0235:<TIN>`), approver (me / someone else + email), last action and sync times. Flow: reserve
→ the taxpayer selects "PLATFORM ACUBE TECHNOLOGIES L.L.C" in EmaraTax (UAE PASS) and confirms on
A-Cube's page within five minutes → `legal_entity.synchronized` (LINK) → active. DELINK → inactive.
Sending answers 409 `EINVOICE_LEGAL_ENTITY_NOT_ACTIVE` or `EINVOICE_LEGAL_ENTITY_DELINKED`.

## Supplier endpoint scheme (decision)

A-Cube's "Formats" sample shows the supplier `EndpointID schemeID="9922"` (`OPTBCNTRLP1005`) and the
buyer `0235`. Its Quick Start, which is what a sandbox legal entity sends, uses `0235` + the
10-digit TIN for both parties, and its responses identify parties as `0235:<TIN>`. A-Cube links a
legal entity by TIN, so it can only route a document whose supplier endpoint is `0235:<that TIN>`.
**Decision:** keep `0235` + TIN as the default, keep the scheme configurable per company
(`companies.peppol_scheme`), and refuse to transmit through A-Cube when the configured endpoint is
not the linked TIN (422 `EINVOICE_SUPPLIER_ENDPOINT_MISMATCH`). Tested in
`tests/unit/einvoice-acube-endpoint-scheme.test.ts` and `tests/db/einvoice-acube.test.ts`.

## Webhooks and idempotency

`POST /api/webhooks/einvoice/acube/:environment/:companyId` accepts the raw, signed request:

1. Optional company webhook token in the `ACUBE_WEBHOOK_TOKEN_HEADER` header.
2. RFC 9421 HTTP Message Signature, Ed25519, keyid `acube`, covering `@method @authority
@target-uri date content-digest`; `content-digest` is checked against the raw body; the public key
   comes from `common.api.acubeapi.com/signature-public-key` (cached 6 h, re-fetched once on a bad
   signature) or `ACUBE_SIGNATURE_PUBLIC_KEY`; `created` must be within 12 h (A-Cube retries ~10 h);
3. The event is stored in `einvoice_provider_events`, deduplicated per company and environment, and
   answered 200 at once. The `einvoice.providerEvents` job
   (every minute, lease + backoff, dead after 10 attempts) processes it, re-reading the resource
   from A-Cube rather than trusting the payload.

Registering destinations with `POST /api/companies/:companyId/einvoicing/acube/webhooks` uses the
credentials for that company and environment. The registrations belong to the A-Cube credential
account. Use a company-dedicated account because the A-Cube API does not provide a taxpayer filter
for destinations. The settings page shows the URL computed from the configured public HTTPS origin.
[A-Cube UAE OpenAPI](https://docs.acubeapi.com/openapi/gov-ae-api.json)

The worker claims the durable queue with a five-minute lease and sends the stored, validated XML.
After a lost response, it searches numbered pages of the outgoing collection and compares the
complete original UTF-8 source, including any BOM or trailing whitespace. Unresolved deliveries
require reconciliation after the retry budget expires. The `einvoice.acubePoll` job refreshes
in-flight documents and enqueues incoming ones every ten minutes.
[A-Cube document pagination](https://docs.acubeapi.com/documentation/gov-ae/documents/search-for-documents)

## Exchange evidence, entity lifecycle and rotation (A2 slice 1)

Full inventory, status-word table and external blockers: [release/A2-ACUBE-INVENTORY.md](release/A2-ACUBE-INVENTORY.md).

- `einvoice_exchange_documents` holds, per outbound revision or inbound document, the participant ids,
  document version, partner ids, the SHA-256 of the source (the bytes are the immutable
  `einvoice_archive` entry it points at) and four independent tracks: validation, dispatch, buyer
  delivery, reporting. Each track has a state, the raw provider word, the provider's time and ours.
  `einvoice_exchange_observations` is the append-only log. Only the words in
  `exchange/status-meanings.ts` are mapped; everything else stays `unmapped`.
- `einvoice_lifecycle_events` is the append-only per-entity lifecycle (onboarding requested, identity
  checked, partner linked, sandbox verified, production enabled, suspended). Production dispatch is
  refused unless `production_enabled`; a suspended entity sends nowhere. Enforcement for a company
  with **no** lifecycle row is opt-in: `EINVOICE_LIFECYCLE_ENFORCE` (default off) keeps companies that
  already send behaving as before (migration 0169 backfills nothing). A company that has a row is
  always gated by its state (`suspended` refuses everywhere; production needs `production_enabled`).
  With the flag on, the strict gate applies to everyone. Production deployments usually run on their
  own database with no sandbox evidence, so an administrator (`team.manage`) may attest
  `sandbox_verified` from `partner_linked` (`attestSandbox: true` on the transition, reason required,
  audited as `einvoice.lifecycle_attested`, marked `attested` in the history); `production_enabled`
  still needs the confirmed EmaraTax appointment. Resuming from `suspended` re-checks the evidence of
  the state it returns to. The lifecycle table is excluded from backups, so a rebuilt company needs
  re-attestation; with the flag off it is not blocked meanwhile.
- Rotation: a retired webhook token (`previousWebhookToken` + `previousWebhookTokenUntil` in the
  sealed credential bundle) and a retired pinned signature key
  (`ACUBE_SIGNATURE_PUBLIC_KEY_PREVIOUS` + `ACUBE_SIGNATURE_PUBLIC_KEY_PREVIOUS_UNTIL`) are accepted until
  their instant, then refused. The instant must be strict ISO 8601 with a zone and at most 30 days
  after the rotation start; anything else is logged once per configuration value (not per webhook)
  as a configuration error and treated as no previous secret. The rotation start is
  `previousWebhookTokenSince` / `ACUBE_SIGNATURE_PUBLIC_KEY_PREVIOUS_SINCE` when set; otherwise it
  is the first time the process saw that value (so it resets on restart: set the start explicitly
  to make the cap durable).
- Verified company-scoped callbacks retry with backoff and dead-letter after 20 failed attempts; an
  operator lists and requeues them (`/api/companies/:companyId/einvoicing/exchange/events/...`). An
  event whose processing lease keeps expiring (a crashing or hung worker) counts a failure each time
  and is dead-lettered at claim time once it reaches the same budget.
- Provider status time: the A-Cube status response is read from `updatedAt` (`acube.ts`). That field
  name is unverified: confirm it against a real A-Cube sandbox response before relying on it. When
  the provider time is missing on the incoming or the stored observation, a different buyer decision
  received later applies (as the legacy track did); when both are present the strictly newer wins.
  Exact replays are caught by the observation dedupe key either way.

## Mandate timeline shown in product

From `server/services/einvoice/scope.ts` (Ministerial Decision No. 244 of 2025): revenue of AED 50
million or more — appoint an ASP by 31 Jul 2026, go-live 1 Jan 2027; below AED 50 million —
appoint by 31 Mar 2027, go-live 1 Jul 2027; government entities — appoint by 31 Mar 2027, go-live
1 Oct 2027. A competitor's site (Wafeq, 2026-11-16) shows 30 Oct 2026 as the appointment date for
the large band; this may reflect a later amendment and must be checked on mof.gov.ae before the
copy is changed. The UI labels the dates with their source and points to mof.gov.ae.

## To verify against the live A-Cube sandbox

How to run it, in plain language: [einvoicing-acube-sandbox-runbook.md](einvoicing-acube-sandbox-runbook.md)
(`npm run test:acube-sandbox`). The adapter is also covered against a local stand-in HTTP server
(`tests/fixtures/pint-ae/asp/acube/mock-server.ts`), which proves our side only: one POST per document,
lost-reply reconciliation, and the 422/400/404/429/503/401 paths.

Set `ASP_DRYRUN_SELLER_TRN` to the sandbox legal entity's TRN and `ASP_DRYRUN_SELLER_TIN` to its TIN
(both shown on the A-Cube dashboard's Legal entities page). The TIN is the seller EndpointID; it is
not always the first 10 digits of the TRN (TRN 135174495481203 has TIN 1651315159). Without
`ASP_DRYRUN_SELLER_TIN` the TRN-derived TIN is used, and A-Cube answers `Legal entity with TIN "..."
not found` when they differ. The sandbox showed the legal-entity status as `Active`.

1. Confirm that `POST /invoices` and `POST /credit-notes` select the legal entity from the supplier
   EndpointID and accept our PINT AE fixtures. [A-Cube UAE OpenAPI](https://docs.acubeapi.com/openapi/gov-ae-api.json)
2. Real 422 body and status words; whether a re-post with the same UUID is refused (no idempotency
   header, duplicate-POST, 401/409/429/5xx or rate-limit behaviour is documented: ask A-Cube).
3. The separate FTA acknowledgment and rejection events for the reporting track.
4. Which webhook authentication A-Cube really sends: the documented shared token, the RFC 9421 signature,
   or both (we verify both). Webhook event names actually delivered (`document.*` vs `invoice.outbound` etc.), the
   delivery-error payload, retry re-signing, the public-key format, and `@target-uri` behind our
   proxy (set `ACUBE_WEBHOOK_BASE_URL`).
5. Legal-entity status casing (the sandbox showed `Active`; `RESERVED` still unconfirmed), reservation expiry, and the sandbox
   "Simulate onboarding" flow end to end.
6. Re-record `tests/fixtures/pint-ae/asp/acube/*.json` from those exchanges.
