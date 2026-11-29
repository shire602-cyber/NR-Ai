# A2 A-Cube exchange: inventory and slice 1 (read on branch `claude/acube-exchange`)

Classification: **working** (built and tested against the in-process fake), **partial**,
**missing**, **externally blocked** (needs A-Cube, the FTA or credentials we do not have).
No call to A-Cube, the FTA, EmaraTax or any ASP was made. There are no credentials, and every
test uses a stubbed `fetch`. Line numbers are for this branch after slice 1.

## 1. Inventory

| Area                      | Class                                                                | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A-Cube adapter            | working (against doc-derived fakes), externally blocked (live proof) | `server/services/einvoice/providers/acube.ts`: config 55-98, login 100-290, `submit` 381, `getStatus` 464, `lookupSubmission` 572, `listInbound` 610, `fetchSource` 662, `inboundOwner` 719, legal entities 743-757, event destinations 797-855.                                                                                                                                                                                                                                                                                                                                   |
| API version consumed      | **missing** (nothing is pinned)                                      | No version segment or header is sent. The only reference is the OpenAPI document named in `docs/einvoicing-acube.md` ("A-Cube UAE OpenAPI", `gov-ae-api.json`, read 2026-11-16 from the public site). The adapter header (acube.ts:7) says "doc-derived". Needs the partner to state the version and its change policy.                                                                                                                                                                                                                                                            |
| Endpoints used            | working (unconfirmed live)                                           | `POST common.api.acubeapi.com/login` (acube.ts:232-258); hosts `ae.api.acubeapi.com` / `ae-sandbox.api.acubeapi.com` (acube.ts:86-91); `POST /invoices`, `POST /credit-notes` (acube.ts:94-95); `GET /invoices\|credit-notes?direction=incoming\|outgoing` paged (acube.ts:520-560); `GET /{kind}/{id}`, `/{kind}/{id}/source`, `/{kind}/{id}/tdd` (acube.ts:464, 662); `POST /legal-entities`, `GET /legal-entities/{id}` (acube.ts:743-757); `GET/POST/PUT /event-destinations` (acube.ts:797-855); `GET common.api.acubeapi.com/signature-public-key` (acube-signature.ts:298). |
| Submit store              | working                                                              | `einvoice_documents` (`shared/schema/einvoicing.ts:24`, one row per invoice, claim lease, attempts, next retry); durable queue `workflow.ts:321` (enqueue), `:693` (claim), `:1188` (persist); `store.ts:334` (upsert); frozen XML + hash (`xmlHash`, `validation.submission`); immutable five-year `einvoice_archive` with UPDATE/DELETE trigger (schema:202, migration 0102). One POST per document is proven by `tests/db/einvoice-acube.test.ts` and the mock server test.                                                                                                     |
| Appointment / onboarding  | working                                                              | `einvoice_asp_appointments` (migration `0158_s4_einvoice_asp_appointments.sql`, schema:339), `server/services/einvoice-appointment.service.ts:32-212`, `einvoice/appointment-scope.ts`, `einvoice_legal_entities` reserve/link/delink (`legal-entities.ts`, `acube-onboarding.ts`). PR #178 lock order (company row first, then appointment) is pinned by `tests/db/einvoice-appointment-lock-order.test.ts:41` (`pg_blocking_pids`). Gate: `submissionAppointmentGate` and `assertLegalEntityCanSend` (`legal-entities.ts:380`).                                                  |
| Account recovery          | working                                                              | `canRecoverAcubeSubmission` `workflow.ts:181`, `lookupAcubeSubmission` `:1386`, `adoptRecoveredEInvoice` `:1416`, `recoverAcubeSubmission` `:1508`; environment/credential re-verification `legacy-tracking.ts:824`; recovery after provider switch and permission change in `tests/db/einvoice-acube.test.ts:1240`.                                                                                                                                                                                                                                                               |
| Reconciliation            | working                                                              | `lookupSubmission` compares the complete original UTF-8 source against paged outgoing documents (acube.ts:572); a 503 or lost reply is treated as ambiguous and never re-posted blind (`workflow.ts:76-83` `AMBIGUOUS_CODES`, `:1160-1180`); "Refresh" attaches an exact document after the budget (`tests/db/einvoice-acube.test.ts:1272`).                                                                                                                                                                                                                                       |
| Callbacks (auth)          | working, secret/key rotation was **missing** (now built)             | `server/routes/einvoice-acube.routes.ts:376-483`: optional per-company token, then RFC 9421 Ed25519 signature covering `content-digest` and `@target-uri` (`acube-signature.ts:210`), 12 h age limit, key fetched (6 h cache, one refresh) or pinned. A callback with no verifiable signature is refused (401).                                                                                                                                                                                                                                                                    |
| Callbacks (idempotency)   | working                                                              | `providerEventKey` `provider-events.ts:137`, unique index `uq_einvoice_provider_events_event` (schema:115-148), stored before processing, duplicate answered 200 `duplicate: true`.                                                                                                                                                                                                                                                                                                                                                                                                |
| Callbacks (ordering)      | working by construction, now also guarded                            | A callback is never trusted for state: `handleDelivered` (`provider-events.ts:382`) re-reads the document from the provider, so a stale payload cannot overwrite a newer state. Slice 1 adds a rank and provider-time guard on the new tracks (see 2.2).                                                                                                                                                                                                                                                                                                                           |
| Callbacks (bounded retry) | **was partial**, now working                                         | `settle` (`provider-events.ts:739`): capped exponential backoff (30 s to 1 h). Verified company-scoped callbacks retried forever and unscoped ones died after 10. Now scoped callbacks dead-letter after `MAX_SCOPED_ATTEMPTS = 20` (about 11 h, longer than the provider's own ~10 h retry) with operator list and requeue.                                                                                                                                                                                                                                                       |
| Polling                   | working                                                              | `runProviderPoll` `provider-events.ts:841` (job `einvoice.acubePoll`, 10 min): refreshes in-flight documents, lists both incoming collections per active legal entity and enqueues under the same key as the webhook.                                                                                                                                                                                                                                                                                                                                                              |
| Inbound receipt           | working                                                              | `handleReceived` `provider-events.ts:430` to `processInboundEInvoice` (`inbound.ts`): checks the buyer against the linked taxpayer, validates PINT AE (XSD, schematron, rules), dedupes per (company, supplier, number) with a hash check (`store.ts:598`), writes the immutable archive, then a **draft** bill through `bills.prepareDraftFromInbound` (`bill-payment.service.ts:2114`); a credit note stays `received` for a person to record the vendor credit. Nothing posts until the existing submit/approve path runs.                                                      |
| Inbound sender validation | **was missing**, now built                                           | Only the buyer was checked. The supplier participant id was never validated. Slice 1 refuses a malformed sender or buyer id before storing (`exchange/participants.ts`).                                                                                                                                                                                                                                                                                                                                                                                                           |
| Inbound linked credit     | partial                                                              | The credit note's `BillingReference` was not parsed. Slice 1 parses it and keeps it on the exchange record; the vendor-credit review flow (`bill-payment.service.ts:1772`) is unchanged and does not yet link to the original bill automatically.                                                                                                                                                                                                                                                                                                                                  |
| Per-entity lifecycle      | **partial (mapping), states missing**                                | `einvoice_legal_entities.status` is reserved / pending / active / inactive (schema:150) plus the appointment (terms accepted, EmaraTax confirmed, revoked). There was no sandbox-verified, production-enabled or suspended state, no history, and nothing refused production dispatch. Built in slice 1 (2.1).                                                                                                                                                                                                                                                                     |
| Stored evidence           | partial                                                              | Present: frozen XML and `xmlHash` on the document (schema:24), immutable archive bytes and SHA-256, provider document id (`providerMessageId`), environment (`validation.submission.environment`), legal-entity id. Missing as first-class, queryable and immutable: participant ids, document version, source hash tied to the status record. Built in slice 1 (2.2).                                                                                                                                                                                                             |
| Status fields             | partial                                                              | Two tracks existed (`delivery_status`, `reporting_status`, each with a timestamp, plus `provider_status`). Validation was only an event row, and handover to the provider and buyer receipt were one `delivery` track. Four tracks with their own timestamps are now stored (2.2).                                                                                                                                                                                                                                                                                                 |
| PINT-AE rule coverage     | working                                                              | `pint-ae-rules.ts` + the vendored XSD and schematron 2026.5 (`validate.ts`); fixtures for standard, zero-rated, exempt, out of scope, reverse charge, credit, foreign currency, debit (`tests/unit/einvoice-pint-ae.test.ts`). Slice 1 adds rounding, FX tax in AED, full and partial linked credit (`tests/unit/a2-outbound-coverage.test.ts`). No defect was found in the builder.                                                                                                                                                                                               |
| `asp-sandbox-dryrun`      | working, externally blocked                                          | `scripts/ops/asp-sandbox-dryrun.ts:52,112` and `tests/unit/asp-sandbox-dryrun.test.ts` only exercise the status logic. Running it for real needs sandbox credentials (not held).                                                                                                                                                                                                                                                                                                                                                                                                   |
| einvoice tests            | working                                                              | 32 unit files with `einvoice` in the name and 15 DB files named `einvoice-*` (two of them against the in-process A-Cube). All fixtures are doc-derived: `tests/fixtures/pint-ae/asp/acube/README.md`.                                                                                                                                                                                                                                                                                                                                                                              |

## 2. Slice 1: what was built

### 2.1 Entity lifecycle (reuses the appointment and legal entity as evidence)

`server/services/einvoice/exchange/lifecycle.ts`, table `einvoice_lifecycle_events` (append-only
trigger: UPDATE always refused, DELETE only when the company itself is deleted).

`onboarding_requested -> identity_checked -> partner_linked -> sandbox_verified -> production_enabled`,
and any state `-> suspended` (resumes only to the state it left). Each step records actor, reason and
time. Forward steps need recorded evidence: a company TIN (identity), an active legal entity
(`partner_linked`), a sandbox document handed to the provider (`sandbox_verified`) and a confirmed,
unrevoked EmaraTax appointment (`production_enabled`).
`assertLifecycleAllowsDispatch` runs inside `assertCanTransmit` (`workflow.ts:132`): production is
refused unless `production_enabled`, any environment refuses `suspended`, and the sandbox needs no
lifecycle. Routes: `GET .../einvoicing/lifecycle`, `POST .../einvoicing/lifecycle/transition`
(`settings.company`, audited as `einvoice.lifecycle_transition`).

### 2.2 Four tracks and exchange evidence

`server/services/einvoice/exchange/exchange-tracks.ts`, `status-meanings.ts`; tables
`einvoice_exchange_documents` and `einvoice_exchange_observations`.

- Per document: direction, provider, environment, invoice or inbound id, document number and type,
  document version (a new source hash for the same invoice is version 2), referenced invoice number
  (credits), supplier and recipient participant ids, provider document id, provider legal-entity id,
  source SHA-256 and a link to the immutable archive entry. A trigger refuses any change to
  identity or the source hash, lets a partner or participant id be set once, and checks that the
  archive row's hash and company match.
- Four tracks, each with `state`, raw provider word, provider time (`*_observed_at`) and our
  recording time (`*_at`): `validation`, `dispatch`, `buyer_delivery`, `reporting`. Delivery
  never writes the reporting track, so a pending or unknown tax outcome stays visible
  (`taxOutcomeUnconfirmed`).
- `einvoice_exchange_observations` keeps every status word seen, with `applied = false` for a stale
  one. Duplicate callbacks and polls hit one dedupe key.
- Written beside the existing two-track update (`history.ts:applyTracks`, inside a savepoint so
  it can never break the legacy write) and for inbound receipts (`provider-events.ts`).
- Labels and explanations in English and Arabic: `einvoicing.exchange.*`, `einvoicing.lifecycle.*`.
  Read API: `GET .../einvoicing/exchange`, `GET .../einvoicing/exchange/:id`.
  No UI component was added in this slice.

### 2.3 Inbound, dispatch recovery, rotation

- Origin authentication, tenant binding, idempotency: existing (table 1). New: a callback that names
  another taxpayer or registration is refused and audited (`einvoice.callback_wrong_tenant`, ids
  only), in `enqueueVerifiedProviderCallback` and `handleReceived`.
- Sender and buyer participant ids validated (`exchange/participants.ts`; scheme `0235` needs a 10
  digit TIN), error `EINVOICE_INBOUND_INVALID_PARTICIPANT`, final (not retried), nothing stored.
- Ambiguous dispatch: existing lookup and recovery reused unchanged. The dispatch track now shows
  `unknown` until the read-only lookup resolves it to `handed_over`; the test proves one POST and one
  remote document after a lost response, and that a 503 is never re-posted blind.
- Rotation: `exchange/credential-rotation.ts`. The sealed credential bundle accepts
  `previousWebhookToken` + `previousWebhookTokenUntil`; a pinned key accepts
  `ACUBE_SIGNATURE_PUBLIC_KEY_PREVIOUS` + `ACUBE_SIGNATURE_PUBLIC_KEY_PREVIOUS_UNTIL`. The retired
  value is accepted only until that instant. (A key fetched from the provider was already re-fetched
  once after a bad signature.) Document gap: the provider-side destination token rotation
  (`PUT /event-destinations`) predates this and is unchanged.
- Dead letter: `listDeadProviderEvents` / `requeueDeadProviderEvent`, routes under
  `.../einvoicing/exchange/events/`.

## 3. Status meanings: confirmed vs unconfirmed

Mapped to a track only where the meaning is stated in the partner documentation cited by
`docs/einvoicing-acube.md` ("A-Cube invoice lifecycle"). **None is confirmed by a live exchange or by
the partner in writing**, so the strongest level in code is `partner_documented`.

| A-Cube word                                                                                                                                                 | Track and state                                                    | Level                                                                                                            |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `processed`                                                                                                                                                 | dispatch `handed_over` (Peppol handover)                           | partner_documented                                                                                               |
| `delivered`                                                                                                                                                 | buyer_delivery `received` (recipient's provider confirmed receipt) | partner_documented                                                                                               |
| `accepted`                                                                                                                                                  | buyer_delivery `accepted` (recipient MLS)                          | partner_documented                                                                                               |
| `rejected`                                                                                                                                                  | buyer_delivery `rejected` (recipient MLS)                          | partner_documented                                                                                               |
| `new`, `valid`, `sending_queued`, `sending_started`, `sending_failed`, `sending_error`, `delivery_failed`, `delivery_error`, `action_required`, `withdrawn` | `unmapped` (stored raw)                                            | **unconfirmed**: the legacy adapter (`tracks.ts:324`) maps them but no partner document in the repo defines them |
| anything else                                                                                                                                               | `unmapped`                                                         | unconfirmed                                                                                                      |

Reporting: no provider word is mapped. TDD availability is not an FTA acknowledgment (docs line
"Confirmation requires a separate FTA acknowledgment"), so the reporting track stays `pending` or
`unknown` until evidenced. The legacy `reported` snapshot for A-Cube is not treated as proof either.
The legacy `delivery` track (unchanged) still uses the older mapping in `tracks.ts`; reconcile it
with this table once the partner confirms the words.

## 4. Known issues found

- Scoped provider callbacks retried indefinitely (no dead letter). Fixed.
- Supplier participant id on inbound documents was never validated. Fixed.
- Wrong-tenant callbacks were dropped silently (no audit row). Fixed.
- Pinned signature key and webhook token could not be rotated without a gap. Fixed.
- `delivery_failed` (provider word) and `ACUBE_*_FAILED` codes map `sending_failed` both as "sending"
  (`tracks.ts:324`) and as an error code (`tracks.ts:378`): inconsistent, unconfirmed. Left as is.
- The A-Cube reporting window (14 days) is an assumption (`tracks.ts` `reportWindowDays`).
- Migration numbering: this branch adds `0168_a2_acube_exchange` after `0162` because other branches
  hold 0164 to 0167. The journal `idx` is sequential (163); re-sequence the file name and tag with
  those branches at merge (`scripts/rehearsal/run.mjs` `stageReleaseSchema` lists it).

## 5. External blockers (needed from A-Cube or the operator)

1. Sandbox credentials (e-mail and password per environment) and a sandbox legal entity per test
   company (two independent TINs). None exist; none were requested or entered.
2. Partner documentation and the API version: a pinned, versioned OpenAPI for the UAE service and the
   change policy.
3. PINT-AE test entities and test documents (accepted, rejected, MLS rejected, FTA acknowledged and
   rejected) that A-Cube will certify.
4. Written definitions of every status word, especially `new`, `valid`, `sending_*`, `delivery_*`,
   `action_required`, `withdrawn`, the FTA reporting acknowledgment and rejection events, and event
   ordering guarantees.
5. The callback signing scheme as actually sent: shared token, RFC 9421 signature, or both; event
   names (`document.*` vs `invoice.inbound`); retry re-signing; public key format and rotation notice.
6. Idempotency behaviour of `POST /invoices` and `/credit-notes` (a re-post with the same UUID,
   duplicate-number refusal, 409/429 rules).
7. Agreement terms: partner terms version, production enablement process, wholesale rates (not shown
   to tenants), support and certification contacts, the FTA report window.
8. Operator-approved synthetic data set for the acceptance run, and a real Postgres to run the
   Postgres-only bill approval assertion (see the test note).

Cases the partner cannot certify yet: anything that depends on a live provider answer (all of the
above), the FTA reporting outcome, and production enablement.
