# Company e-invoicing configuration

Choose A-Cube in the company's e-invoicing settings. A new company has no selection. The
provider setup, legal entity and EmaraTax appointment are for that company. Its configuration check
reads local configuration and returns `not_selected`, `not_configured` or `configured`. A configured
company still needs an active provider legal entity before it can send.

`ACUBE_ENV` selects `sandbox` or `production` and defaults to `sandbox`. Provision separate credentials for each environment. Work already queued or sent stays
bound to its original provider and environment. Changing the environment pauses that work until
its original environment is available again.

## Runtime credentials

The runtime reads an encrypted bundle from the secret store through an injected environment variable
or an injected path to a mounted file. The variable is
`EINVOICE_<PROVIDER>_<ENVIRONMENT>_<COMPANY_UUID_WITHOUT_HYPHENS>_CREDENTIALS`, with all components
in uppercase. Append `_FILE` to inject a path instead of the ciphertext. The ciphertext contains
the company UUID, provider and environment so it cannot be reused by moving it to another company
or environment.

The offline command `npx tsx scripts/ops/einvoice-seal-credentials.ts <company-uuid> <provider> <environment>`
reads JSON from standard input. Pipe JSON from the authorized secret manager and pipe the encrypted
result directly to the destination secret store. Run the command with the same vault key as the app,
injected as `TOKEN_ENCRYPTION_KEY` or, when absent, `SESSION_SECRET`. Re-seal the bundles before rotating
that key.

- A-Cube bundles contain `email`, `password` and optional `webhookToken`.

A-Cube callbacks use `/api/webhooks/einvoice/acube/<environment>/<company-uuid>`. Set
`ACUBE_WEBHOOK_BASE_URL` to the public HTTPS origin. E-invoicing settings shows the selected
provider URL under **Developer details**. A company administrator registers or updates the
destinations using `POST /api/companies/<company-uuid>/einvoicing/acube/webhooks` with `{}` and normal
authentication. The route uses that company's A-Cube credentials in the current environment.

A-Cube's destination API configures events for the credential account. Use an account dedicated to
the company for this registration. The company UUID in the callback URL selects the local
credentials. A-Cube does not expose a taxpayer filter in its destination registration. The app
verifies the Ed25519 signature over the URL and raw body and checks company ownership against
authenticated provider data before using the event. It also requires the configured header when the
bundle has a webhook token. [A-Cube UAE OpenAPI](https://docs.acubeapi.com/openapi/gov-ae-api.json)

**Direct signed XML endpoint** in settings is a separate inbound upload. It is listed only when its
own HMAC configuration is enabled.

The standalone legacy adapter tooling has its own direct environment configuration. A company's
settings and submission flows resolve the company's encrypted bundle.

## Restore tracking for an older e-invoice

Open the e-invoice status to restore tracking for an older submission with a missing environment
or an unknown provider document ID. The service uses the invoice's recorded provider. When the ID
is missing, A-Cube must return one exact match for the saved outbound XML.
A verified email and the company's tax submission permission are required.

Verification is available in the provider's current runtime environment when the company has a
scoped encrypted credential bundle for it. The provider must confirm the original document.
Successful verification saves the environment, records an audit entry, and lets signed callbacks
and polling continue. If the provider environment has moved, an operator must restore the
original environment setting before verifying the document.

The invoice status and list show the report-by date recorded when submission was queued. A saved
deadline remains visible after a contact or mandate change. When older submitted records lack
the original obligation or deadline, those missing facts remain unavailable. Before submission,
the preview uses the current buyer and company settings. Provider reporting observations remain
visible even when the local obligation is unknown.

An older A-Cube validation refusal can also be verified when the invoice has one direct attempt
and the original audit records its environment. The saved XML, refusal history and seller must
agree with that record and the company's active A-Cube connection. Verification records the
connection and leaves the refusal in place. After correcting the invoice, use the separate
resubmit action to validate and queue it under the original invoice number.

## Registered VAT tax group (intra-group supplies, #478)

Ministerial Decision 197 of 2026 Art 2 excludes supplies between members of the same registered
VAT tax group from e-invoice reporting for 24 months from 1 January 2027. Muhasib implements the
window as invoice issue dates 2027-01-01 through 2028-12-31 inclusive (owner decision: the supply
date plays no part; an invoice with no issue date yet uses today in Asia/Dubai). Evidence lives in `einvoice_tax_group_memberships` (migration 0185): one row for the seller
company (no contact) and one per buyer contact, each with the group TRN, an inclusive effective
range and a required evidence reference; rows are created and ended (never deleted) by users with
`settings.company`, each audited. `server/services/einvoice/tax-group.ts` turns the rows into
`reportingRequired({ intraGroup })`, used by the status view, the compliance pills, the document
list, preflight and submission. The outcome is recorded as `reportingRequired: false` (and
`reportingExclusion` on preflight). Delivery is unchanged, so voluntary e-invoicing still works.
Fail closed: no matching evidence, a different group, or a day outside the window leaves reporting
mandatory. A per-transaction exclusion flag is not implemented.
