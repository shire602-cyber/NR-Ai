# Muhasib.ai public API (v1)

The public API is a versioned REST subset served at `/api/v1`. The machine-readable contract is
`/api/v1/openapi.json` (copy: [`openapi.json`](./openapi.json), regenerated from the zod schemas in
`server/routes/public-api.routes.ts`; `tests/unit/public-api-openapi.test.ts` fails when it drifts).

## Authentication

Create a key in **Settings → Developer Settings → API keys** (Enterprise plan, `settings.company`
permission). The full key (`muh_` + 64 hex) is shown once; only its SHA-256 hash and an 8-character
indexed prefix are stored.

```
Authorization: ApiKey muh_0123…      # preferred
X-API-Key: muh_0123…                  # alternative
```

- A key is bound to **one company**; every request reads and writes that company only. Another
  company's row id answers `404`.
- Keys are accepted on `/api/v1` only. Any other route answers `401 API_KEY_NOT_ACCEPTED`; the web
  app's session/JWT routes never accept keys.
- `last_used_at` is updated on use (at most every 30 seconds).
- Revoked or expired keys answer `401 API_KEY_INVALID` / `API_KEY_EXPIRED`.

## Scopes

| Scope            | Allows                                           |
| ---------------- | ------------------------------------------------ |
| `read:invoices`  | `GET /invoices`, `GET /invoices/{id}`            |
| `write:invoices` | `POST /invoices` (creates a **draft** invoice)   |
| `read:contacts`  | `GET /contacts`                                  |
| `write:contacts` | `POST /contacts`                                 |
| `read:bills`     | `GET /bills`                                     |
| `read:payments`  | `GET /payments`                                  |
| `write:payments` | `POST /invoices/{id}/payments` (issued invoices) |
| `read:accounts`  | `GET /accounts`                                  |
| `read:reports`   | `GET /reports/trial-balance?from=&to=`           |

A missing scope answers `403 INSUFFICIENT_SCOPE` with `details.required`.

## Rate limits

Each key has its own per-minute limit (default 120, set when the key is created). Over the limit:
`429 API_KEY_RATE_LIMITED` with a `Retry-After` header (seconds). The global per-IP limits still apply.

## Plan

The API is the `apiAccess` feature (Enterprise). With billing enforcement on, a key of a company on a
lower plan answers `403 TIER_LOCKED`.

## Writes

Bodies are strict: unknown keys or server-owned keys (`companyId`, `status`, `number`, …) answer
`400 VALIDATION_ERROR` with `fields`. Money is decimal AED (`"1234.50"` or a number with at most two
decimals). Writes are attributed to the user who created the key.

## Idempotent payments (`POST /invoices/{id}/payments`)

Send an optional `Idempotency-Key` header (8-128 characters: letters, digits, `.` `_` `:` `-`; else
`400 INVALID_IDEMPOTENCY_KEY`). A retry with the same key on the same invoice returns the stored
receipt with `201` and the response header `Idempotent-Replayed: true`; no second payment is
recorded. The same key with a different amount or payment account answers
`409 IDEMPOTENCY_KEY_REUSED`.

`409 IDEMPOTENCY_KEY_VOIDED` applies only when a same-day void deleted the receipt row: within the
72-hour window the retry is refused, so check the invoice's payments before recording again with a
new key. A void that keeps the row (a dated reversal) does not delete the key: the retry replays
the voided receipt (`"voided": true`). A payment that Muhasib moved to the company's bank account
(the payment-account repair) keeps its key, so a retry still replays the moved receipt with
`Idempotent-Replayed: true`, even when the retry names the old payment account.

## Voided payments (`GET /payments`, `GET /api/companies/:companyId/invoices/:invoiceId/payments`)

A payment voided on the same day as its journal is deleted. One voided on another day (its period
is locked, or the void was given a date) is kept and offset by a second, negative row, so as-of
balances tie to the ledger on every date:

- the kept original carries `"voided": true` (the field is absent otherwise);
- the offsetting row has `method: "payment_reversal"`, a negative `amount`, `date` = the date of the
  GL reversal, and `reversesPaymentId` = the original's `id` (also in `reference`);
- `payment_reversal` is reserved: it cannot be sent as a `method` on write.

Both fields are additive and derived from existing columns (no schema change). Sum `amount` over
the rows to net them; to list only live receipts, drop rows with `voided: true` and rows with
`method: "payment_reversal"`.

## Errors

`{ "message": "...", "code": "SOME_CODE", "details"?: {...} }` — see the error table in
`server/http/README.md`.

## Webhooks

See [`webhooks.md`](./webhooks.md). Backups and data portability: [`backups.md`](./backups.md).
Migration from other systems: [`imports.md`](./imports.md).

## App API compatibility for bills and invoices

The web app's session-authenticated bill list (`GET /api/companies/{companyId}/bills`) and bill
detail (`GET /api/bills/{id}`) retain snake_case fields. PostgreSQL decimal amounts such as
`total_amount` and `amount_paid` are JSON strings in document currency. Computed list amounts
`open_balance` and `open_balance_base` are JSON numbers in document and functional currency,
respectively. The corresponding app invoice responses use camelCase fields and numeric amounts
such as `total` and `vatAmount`. Consumers should read each endpoint's native shape and parse
bill decimal strings with decimal arithmetic. The separately versioned `/api/v1` responses follow
the [OpenAPI contract](./openapi.json).
