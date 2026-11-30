# Firm bulk operations API (`/api/firm/bulk/*`)

All endpoints need a signed-in firm staff member (`requireFirmAccess`: NR staff, a platform
admin, or a member of an approved accounting firm). Every request is scoped to the caller's
firm: a client of another firm is never a valid target. Viewers are read-only.

## Shared request contract (R15-07)

```jsonc
{
  "companyIds": ["<client uuid>", "..."], // optional on read endpoints, 1..500 items
  "period": "2026-Q3", // optional: "YYYY-MM", "YYYY-Qn" or "Qn YYYY"
}
```

- `companyIds` omitted: every client the caller may access (firm_owner: all clients of the
  firm; other roles: assigned clients). Endpoints that create documents require it.
- `period` omitted: the current calendar quarter (the VAT queue instead uses each client's own VAT period, below). Responses report the normalised label
  (`"Q3 2026"` or `"2026-07"`).
- Unknown body keys are rejected (`strictBody`).

### Errors (same shape on every bulk endpoint)

| Status | `code`                   | When                                                                                                       |
| ------ | ------------------------ | ---------------------------------------------------------------------------------------------------------- |
| 400    | `VALIDATION_ERROR`       | Bad shape: empty or non-uuid `companyIds`, unknown `period` format, unknown key. `fields` names the field. |
| 400    | `BULK_VALIDATION_ERROR`  | A required list is empty after scoping, or the CSV header is missing a column.                             |
| 403    | `BULK_COMPANY_FORBIDDEN` | One or more `companyIds` are outside the caller's scope. `details.rejectedCompanyIds`.                     |
| 403    | `FIRM_PERMISSION_DENIED` | The caller's firm role lacks the permission (see `shared/access.ts`).                                      |
| 403    | `FIRM_READ_ONLY`         | Viewer role on a write endpoint.                                                                           |

## Endpoints

| Method | Path                                | Body                                                                          | Permission           |
| ------ | ----------------------------------- | ----------------------------------------------------------------------------- | -------------------- |
| POST   | `/api/firm/bulk/vat-queue`          | contract                                                                      | read                 |
| POST   | `/api/firm/bulk/period-close`       | contract (period now optional; previously required free text)                 | read                 |
| GET    | `/api/firm/bulk/bank-import-status` | —                                                                             | read                 |
| POST   | `/api/firm/bulk/invoices`           | contract + `serviceDescription`, `amount`, `vatRate?` (`companyIds` required) | `firm.clients.write` |
| POST   | `/api/firm/bulk/ocr`                | `{ items: [{ companyId, imageData, filename? }] }` (1..20)                    | `firm.clients.write` |
| POST   | `/api/firm/bulk/journal-import`     | `{ csv, dryRun? }`                                                            | `firm.bulk.run`      |
| POST   | `/api/firm/bulk/report-pack`        | contract                                                                      | read                 |

### VAT filing queue (T-068)

`POST /api/firm/bulk/vat-queue` returns one row per client:

- `period` omitted: each client is read for its own current VAT period (its start month and
  filing frequency, `currentVatPeriodForCompany`: the most recent period that ended before today in
  Dubai). `period` given: that period applies to every client (`periodSource: "requested"`).
- "Own period" means the last ended period (the return to file), the same period the bookkeeper dashboard plans. The open period containing today is not shown.
- `status` is the status of the VAT return whose `periodStart`/`periodEnd` equal the row's period; with no such return it is `"none"` (not started), never an earlier period's status.
- VAT group members (`vatGroupMember: true`) show standalone figures (intra-group supplies counted), not the group return; the UI labels them and leaves them out of the payable and refund totals.
- `period` is empty for a staggered period (not a calendar month or quarter); render `periodFrom`/`periodTo`.
- Every row has `period` (label), `periodFrom`, `periodTo` (YYYY-MM-DD), `periodSource`
  (`"company"` or `"requested"`) and `vatGroupMember` (true when the client belongs to a VAT
  group; the figures are its standalone position, not the group return).
- `totalSales`, `totalPurchases` and `vatPayable` (AED) come only from `computeVat201`, read
  from integer-fils boxes and converted once (`totalSales` = box 8 less boxes 2, 3, 6, 7, i.e. boxes 1a-1g + 4 + 5; `totalPurchases` = box 11).
  `vatPayable` is signed (a refund is negative).
- If the engine fails for a client the three figures are `null` (never 0), `complete` is false and
  `issues` is `["VAT_COMPUTE_FAILED"]`. Clients with `null` figures stay out of any total.

### Bulk journal import (R15-16)

One CSV for many clients. Header row (case-insensitive; aliases in brackets):

```
company [company_id, client], entry_ref [entry, reference, ref], date, account_code [account],
description [memo], debit, credit
```

- `company` is the client UUID or a unique exact client name within your firm. Use a
  UUID when two clients share a name. Both preview and import reject ambiguous names.
- Lines referring to the same client and sharing `entry_ref` form one entry,
  even when some lines use the UUID and others use the exact name. They must share one date
  (`YYYY-MM-DD`), each line has exactly one of debit/credit (≤ 2 decimals), the entry has at
  least two lines and balances to the fils, and every account code exists in that client.
- Valid entries are posted through the ledger kernel (`postJournal`, source
  `firm_bulk_import`, idempotency key `firm-bulk:<firm>:<client>:<entry_ref>`), so re-sending
  the same file replays instead of double-posting. Invalid entries are skipped and reported.
- `dryRun: true` validates without posting.

Response (`200` when anything posted/replayed or on a dry run, else `422`):

```jsonc
{
  "summary": { "entries": 6, "posted": 2, "replayed": 0, "invalid": 4, "failed": 0 },
  "entries": [
    {
      "company": "Beta LLC",
      "entryRef": "JE-2",
      "status": "invalid",
      "rows": [6, 7],
      "errors": [{ "row": 6, "message": "Entry is not balanced: debits 100.00 vs credits 90.00" }],
    },
  ],
  "rowErrors": [{ "row": 12, "field": "date", "message": "Date must be YYYY-MM-DD" }],
}
```

Row numbers are spreadsheet rows (the header is row 1). Limits: 2 MB, 5,000 lines.

### Period-close VAT readiness (T-129, T-154)

`POST /api/firm/bulk/period-close` reports `checks.vatState` per client: `prepared`,
`not_prepared` (blocks, issue `VAT return not prepared`) or `not_applicable` (shown as a dash,
not a tick; also used for a non-registered non-member whose only proof is its own return; one
carried by an accessible group return shows `prepared`).

- A former member whose period was filed by a group return of a company the user cannot access (another firm, or MFA not passed) is
  blocked with the distinct issue `VAT period carried by a group return you cannot access`. A
  current member whose representative is not accessible gets the same issue.
- Known heuristic: for a current member with nothing group-carried on the representative's
  periods, the member's own periods and own prepared returns decide (it may have joined
  mid-period). There is no join-date check, so "joined mid-period" cannot be told from "the group
  return is not started yet"; with no prepared own return the member stays blocked.

### Cross-client report pack (R15-16)

`POST /api/firm/bulk/report-pack` returns `application/zip` with one trial-balance workbook
per client for the period (from the reporting kernel) plus `index.csv`
(`client, company_id, file, balanced, total_debits, total_credits`).

## Command centre batch endpoints

`/api/firm/command-center/batch/*` take `{ companyIds: uuid[1..500] }` and need
`firm.bulk.run` (firm_owner). Requested ids outside the caller's scope are listed in
`rejectedCompanyIds`; if none are accessible the answer is `403`.
`batch/chase-documents` is NR-only (document chasing is an NR firm-management feature).
