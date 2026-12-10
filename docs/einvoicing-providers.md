# UAE e-invoicing provider: A-Cube (E1/E2)

A-Cube is the only e-invoicing provider (owner decision 2026-12-01: Complyance is no longer a
partner and its code, routes, locale keys and env were removed). It implements the
`EInvoiceProvider` interface, two-track status model, onboarding table and durable queues, which
stay provider-neutral so another accredited provider can be added later.

| Provider | Legal name (MoF register)       | Accreditation | Notes                                      |
| -------- | ------------------------------- | ------------- | ------------------------------------------ |
| A-Cube   | Platform ACube Technologies LLC | 188961        | [einvoicing-acube.md](einvoicing-acube.md) |

A company row or `EINVOICE_PROVIDER` value that still names `complyance` is treated as not
connected: the provider is not in the registry, boot logs a warning and nothing crashes. Existing
`complyance` rows (documents, legal entities, `companies.einvoice_partner`) are left in place; no
migration rewrites them.

Register: https://mof.gov.ae/en/about-us/initiatives/einvoicing/einvoicing-accredited-service-providers-asps/
(read 2026-11-17, 88 providers).

## Switching

Set up the company's encrypted credentials and provider environment using the
[company runtime guide](einvoicing-company-runtime.md). The Settings card shows local configuration
status. Changing providers requires a new EmaraTax appointment. Existing submission and status
work stays pinned to the provider and environment that received it.

## Partner choice, identity and the approver link (WQ5)

There is no default partner. Settings → E-invoicing lists every provider compiled into the build
(from `registeredProviderIds()`, so the card names none in code) and the company stores its choice
in `companies.einvoice_partner`. "Verify with partner" calls the selected provider's
`…/einvoicing/<id>/sync` route once the company's credentials are configured. The company can also
record its own unverified confirmation (`einvoice_appointment_confirmed_at`).

- Seller identity (`PUT /api/companies/:id/einvoicing/identity`, Settings → Company card and the
  first-invoice prompt): stored TIN (`einvoice_tin`, 10 digits starting with 1, must match the
  first 10 digits of the CT TRN and the VAT TRN when those are set), seller ID type and number
  (`seller_id_type` TL / EID / PAS / CD; a passport needs `seller_id_country`, ibr-012-ae), district,
  PO box, Arabic legal name and address. The EndpointID is the ASP participant id, else the stored
  TIN, else the CT TRN's (then the VAT TRN's) first 10 digits.
- Approver link: `einvoice_approver_links` (hashed 256-bit token, 14-day expiry, revocable,
  single-purpose). The no-login page `/portal/einvoicing-approve/:token` shows the company's display name,
  the chosen partner and the EmaraTax steps, never the TRN or TIN (owner decision pending), and
  Done notifies the owner through the email outbox.
- Code: `server/services/einvoice/identity.ts`, `server/routes/einvoice-identity.routes.ts`,
  `client/src/components/einvoice/EInvoicePartnerCard.tsx`, `TaxReadyModal.tsx`,
  `CompanyTaxIdentityCard.tsx`, `client/src/pages/EInvoicingApprove.tsx`, migration 0128.

### Firm appointment tracker (`/firm/einvoicing-appointments`)

NR's clients must appoint an accredited provider on EmaraTax before 31 Mar 2027. The firm screen
`GET /api/firm/einvoicing/appointments` (page `/firm/einvoicing-appointments`, reached from the
Practice strip; permission `firm.clients.read`, handle `FIRM_UI_PERMISSIONS.viewEInvoiceAppointments`)
lists one row per client the caller may see (the client portfolio's scope: firm owners all firm
clients, staff the ones assigned to them). It is read-only, adds no column and runs a fixed set of
set-based queries. It returns booleans for the TRN and identity, never a TRN or TIN value.

There is one rule for a client's state: `firmEInvoicingStates` (`server/services/einvoice/identity.ts`,
re-exported as `clientEInvoicingStates`), the same one behind the firm console's e-invoicing column.
The tracker shows its values directly, with the console's labels (`firm.einvoicingState.*`), and never
derives a stage of its own. In display order: `identity_missing`, `partner_not_chosen`,
`appoint_partner`, `awaiting_approval`, `approver_done`, `self_confirmed`, `connected`. `connected`
needs the company's provider configured for the deployment's environment AND an active legal entity
for the current onboarding taxpayer, so an active entity with no configured provider is not connected.
The route applies the console's `requireFirmCompanyMfa` gate before returning data.

Activity: sales invoices not draft/void in the last 12 months, vendor bills not draft/rejected/void
in the last 12 months, and e-invoice documents in the current subscription year (usage counters)
only when the latest subscription is the e-invoicing package (null otherwise); the internal cap and
remaining figures are never returned.

## Provider-neutral layer (keep in either case)

- `server/services/einvoice-provider.ts` (interface: optional `requiresLegalEntity`, `displayName`,
  `inboundOwner`, `legalEntityPatch`, `listInbound`, `fetchSource`, `getReportingStatus`,
  `lookupSubmission` hooks), `providers/types.ts`, `providers/registry.ts`
- `server/services/einvoice/provider-events.ts` (durable inbox, `runProviderEvents`, `runProviderPoll`),
  `legal-entities.ts`, `tracks.ts`, `workflow.ts`, `status-view.ts`, `history.ts`, `inbound.ts`
- `server/routes/einvoice-provider.routes.ts`
- `client/src/components/einvoice/EInvoiceProviderCard.tsx`, `ProviderCardParts.tsx`,
  `provider-card-steps.ts`, `EInvoiceStatus.tsx`
- Migrations 0116 and 0117 (never delete an applied migration; the columns are provider-neutral;
  0117 keeps its historical Complyance file name)

Neutral code never falls back to a provider's error code or locale key: when a provider gives no
code of its own the workflow records `EINVOICE_VALIDATION` / `EINVOICE_DELIVERY_FAILED`, and the
neutral cards use `einvoicing.notConnected`.

## When the provider may already hold a document (needs_link)

Applies to every provider except the mock one (T-709, T-746). When a dispatched submission ends
without an answer (timeout, 5xx, a worker that died after its claim) the document gets the sticky
`validation.submission.mayHaveLanded` flag. The flag, not the last error code, blocks a resend; only
the operator release clears it. A document with the flag retries while attempts remain and then
becomes `needs_link`; 401/402/408/429 answers on such a retry never make it resendable.

- HTTP 408/429 are `PROVIDER_THROTTLED` (request not processed: retryable, never ambiguous).
- HTTP 409 on a fresh send is a rejection (`PROVIDER_CONFLICT`). After an ambiguous attempt the
  provider most likely holds the document: an id in the 409 body is adopted as a link, otherwise the
  document becomes `needs_link`.
- A poll answered 404/410 is `PROVIDER_DOCUMENT_NOT_FOUND`. A submitted document the provider has not
  recognised in 3 consecutive polls over more than 24h becomes `needs_link` with
  `EINVOICE_PROVIDER_DOC_MISSING`; the recorded id stays until an operator action replaces it.
- Operator exits (both need `tax.submit` and transmit nothing): `POST /api/invoices/:id/einvoice/link`
  (one read-only status lookup of the typed id on the pinned provider, then the guarded adoption) and
  `POST /api/invoices/:id/einvoice/release` (the operator confirmed the provider does not hold it:
  `delivery_failed`, flag cleared, any stale id kept as `previousProviderMessageId`, audited).
- Code: `server/services/einvoice/recovery.ts`, `workflow.ts` (`interpretSubmitResult`),
  `client/src/components/einvoice/NeedsLinkActions.tsx`.

## What discarding a provider really takes

A provider is not only its own files. Besides deleting them, a discard edits a short list of
touch points outside them (route registration, the webhook raw-body prefix and CSRF exemption,
env detection, error-code lists, the settings-card entry, marketing copy) and deletes its locale
keys. The lists below are complete: `tests/unit/einvoice-provider-discard.test.ts` reads this file
and fails when a source file outside a provider's Delete/Edit lists names that provider in code,
when a kept file imports a file on the Delete list, or when a locale key that names the provider
(or is used only by its deleted files) is not covered by its locale-key list. Comments that name
more than one provider may stay.

## Discarding A-Cube (if another provider is signed instead)

### Delete

- `server/services/einvoice/providers/acube.ts`
- `server/services/einvoice/providers/acube-onboarding.ts`
- `server/services/einvoice/acube-signature.ts`
- `server/routes/einvoice-acube.routes.ts`
- `client/src/components/einvoice/AcubeConnectCard.tsx`
- `tests/fixtures/pint-ae/asp/acube/`
- `tests/unit/einvoice-acube-adapter.test.ts`
- `tests/unit/einvoice-acube-signature.test.ts`
- `tests/unit/einvoice-acube-endpoint-scheme.test.ts`
- `tests/db/einvoice-acube.test.ts`
- `docs/einvoicing-acube.md`

### Edit

- `client/src/components/marketing/phase/content.ts` — update the bilingual e-invoicing product copy.
- `client/src/components/marketing/phase/PhaseSite.tsx` — remove the provider from the homepage.
- `client/src/components/marketing/plans.ts` — update the plan comparison e-invoicing line.

- `server/services/einvoice/providers/registry.ts`: the `ACUBE_PROVIDER_MODULE` import and list entry
- `server/services/einvoice/providers/company-credentials.ts`: the A-Cube credential schema
- `server/services/einvoice/providers/company-provider.ts`: scoped authentication configuration for the provider
- `server/services/einvoice/workflow.ts`: provider-specific reconciliation rules and error codes
- `server/services/einvoice-appointment.service.ts`: the `acube` name in `sandboxSendExempt` (the sandbox send exemption from the appointment gate, T-1082)
- `server/services/einvoice/legacy-tracking.ts`: A-Cube original source and outbound reference proof
- `server/routes.ts`: `registerEInvoiceAcubeRoutes` import and call
- `server/routes/einvoice.routes.ts` exposes the A-Cube submission reconciliation action.
- `scripts/ops/asp-sandbox-dryrun.ts`: the `acube` entry in `ASP_REQUIREMENTS` and its branch in `runProvider`
- `server/http/body-limits.ts`: the `/api/webhooks/einvoice/acube` entry in `RAW_WEBHOOK_PREFIXES`
  (shared by `server/index.ts` and `tests/db/harness.ts`)
- `server/middleware/csrf.ts`: the A-Cube webhook exemption
- `server/middleware/companyRolePolicy.ts` sets the permission for A-Cube settings writes.
- `client/src/components/einvoice/EInvoiceProviderCard.tsx`: the `acube` entry in `PROVIDER_CARDS`
- `server/services/einvoice/provider-events.ts`: `runAcubePoll` / `ACUBE_POLL_JOB` (the A-Cube job alias)
- `server/services/einvoice/legal-entities.ts`: the `patchFromAcube` alias
- `server/services/einvoice/tracks.ts`: `mapAcubeDeliveryStatus`, `acubeStatusErrorCode` and the
  `ACUBE_*` entries of `EINVOICE_ERROR_CODES`
- `server/services/einvoice/status-view.ts` maps A-Cube receipt and reporting states for display.
- `client/src/components/einvoice/EInvoiceListCell.tsx` shows the A-Cube recipient receipt badge.
- `client/src/components/einvoice/EInvoiceStatus.tsx` shows the A-Cube recipient receipt in history.
- `client/src/components/einvoice/einvoice-meta.ts`: the `ACUBE_*` entries of `KNOWN_ERRORS`
- `server/services/einvoice-submit.service.ts`: the `ACUBE_*` entries of `TRANSIENT_POLL_CODES`
- `server/services/einvoice/exchange/status-meanings.ts`: the A-Cube status words and their documented meanings (A2)
- `server/services/einvoice/exchange/exchange-tracks.ts`: the `ACUBE_*` error codes that mark a validation refusal or an ambiguous dispatch (A2)
- `server/config/pilot-exclusions.ts`: the `einvoice.acubePoll` entry of `JOB_FEATURES`
- `server/middleware/pilotFeatureExclusions.ts`: the `companies/*/einvoicing/acube` entries of the `einvoiceTransmission` group
- `server/services/einvoice/exchange/credential-rotation.ts`: the pinned `ACUBE_SIGNATURE_PUBLIC_KEY_PREVIOUS*` rotation (A2)
- `shared/capabilities.ts`: the `ACUBE_*` env vars and detection branch
- `client/src/components/marketing/phase/pages/PricingPage.tsx`: the provider name in the e-invoicing feature line (en + ar)
- `tests/unit/einvoice-provider-registry.test.ts`: drop the A-Cube expectations
- `.env.example`: the A-Cube block

### Locale keys (en + ar)

- `einvoicing.acube*`
- `einvoicing.connectAcube`
- `einvoicing.err_ACUBE_*`
- `serverErrors.ACUBE_*`
- `einvoicing.step(Reserve|Approve|Synced)*`
- `einvoicing.approver*`
- `einvoicing.leStatus_none`
- `einvoicing.leStatus_reserved_neutral`
- `einvoicing.delinkedBody_neutral`
- `einvoicing.stepsTitle`
- `einvoicing.tinLabel`
- `einvoicing.tinMissing`
- `einvoicing.emaraStep(1|2|3)`
- `einvoicing.checkStatus`
- `einvoicing.peppolAddress`
- `einvoicing.legalName`
- `einvoicing.lastSync`
- `einvoicing.reservationExpires`
- `einvoicing.corner2Title`
- `einvoicing.corner5Body`
- `einvoicing.reportWindowAssumption`
- `einvoicing.requestConnectionSubject`
- `einvoicing.emaraStep4`
- `einvoicing.delinkedBody`
- `einvoicing.accreditation`
- `einvoicing.publishedOnPeppol`
- `activityLog.action.company.einvoicing_acube_reserve`
- `marketing.faq4A`
- `marketing.prEveryEinvoiceBody`

Env to unset: `ACUBE_*`.

After discarding: `npm run check`, `npm test`, `npm run test:db`, `npm run build`.

## Generic HTTP adapter mapping (T-790)

The HTTP adapter (`server/services/einvoice-provider-http.ts`) is configured by an optional mapping
file (`EINVOICE_ASP_MAPPING_FILE`). Its credentials are deployment-wide: every company posts to the
same ASP account.

- `request.idempotencyHeader` (default `Idempotency-Key`; `null` turns it off): the key sent on submit
  is `<uuid>:<sha256 of the XML>`, so a regenerated document (same uuid, new bytes) never replays an
  old answer.
- `response.invoiceNumber` / `response.uuid` (opt-in, no default): dotted paths where the ASP's status
  body echoes the invoice number / uuid. When set and the body carries a value, `verifyDocument`
  (operator link, 409 auto-adopt) rejects a document whose echoed value differs. Prefer a mapping that
  echoes the uuid: without it the cross-company duplicate check is first-come-first-served (the first
  invoice to adopt a provider document id keeps it).
