# Migration factory (B3, slice 1)

How a customer's opening position moves into Muhasib: documented CSV files, a preview with row-level
errors, signed control totals, a reversible draft, the company owner's approval, posting through the
ledger and settlement seams, and a tie-out to the signed controls. Everything below is company
scoped (`/api/companies/:companyId/migrations`).

Slice 1 covers two scopes. `historical` (agreed historical transactions) is refused with
`MIGRATION_SCOPE_NOT_AVAILABLE` until a later slice. The one priority source is the documented
generic CSV in this file; a customer's own export is brought in by mapping its columns onto it. Which
accounting system to support first is decided from pilot demand (not chosen here).

## Scopes and files

| Scope              | Required file | Optional files                                             |
| ------------------ | ------------- | ---------------------------------------------------------- |
| `opening_balances` | trial_balance | opening_stock                                              |
| `balances_ar_ap`   | trial_balance | open_invoices, open_bills, invoice_payments, opening_stock |
| `historical`       | not available |                                                            |

A file the scope does not accept is refused (`MIGRATION_FILE_NOT_IN_SCOPE`).

## CSV schema

Plain CSV, a header row first, UTF-8 (a BOM is fine), at most 5,000 data rows and 900,000 characters
per file. Row numbers in errors are spreadsheet rows (the header is row 1).

Column formats:

- **money** AED decimal string with at most 2 decimals: `1250`, `1250.5`, `1,250.50`. No currency
  text, no sign (a negative or bracketed amount is `NEGATIVE_AMOUNT`). Converted to integer fils
  through `shared/money.ts`; more than 2 decimals is `INVALID_AMOUNT`, never rounded. Slice 1 is
  base currency (AED) only.
- **date** `YYYY-MM-DD`, a real calendar date.
- **integer** digits only, above zero.
- **text** free text, trimmed.

Header spelling: the canonical field name below, or one of the aliases the loader recognises
(case and punctuation ignored); anything else is mapped with a mapping (next section).

### trial_balance (opening trial balance lines)

| Column         | Required | Format | Notes                                                    |
| -------------- | -------- | ------ | -------------------------------------------------------- |
| `account_code` | yes      | text   | A code in the company's chart. Natural key.              |
| `account_name` | no       | text   | Informational; the chart's name wins.                    |
| `debit`        | no       | money  | Debit balance. A line has a debit or a credit, not both. |
| `credit`       | no       | money  | Credit balance.                                          |

A line with no debit and no credit is excluded automatically (`ZERO_BALANCE`).

### open_invoices (open A/R)

| Column               | Required | Format | Notes                                            |
| -------------------- | -------- | ------ | ------------------------------------------------ |
| `invoice_number`     | yes      | text   | Natural key.                                     |
| `customer_name`      | yes      | text   | Must match a customer, or be created on resolve. |
| `invoice_date`       | yes      | date   | Not after the cut-over date.                     |
| `due_date`           | no       | date   |                                                  |
| `total`              | yes      | money  | Original invoice total, above zero.              |
| `amount_outstanding` | yes      | money  | Unpaid at the cut-over date; not above `total`.  |

### open_bills (open A/P)

Same shape with `bill_number` (natural key), `vendor_name`, `bill_date`, `due_date`, `total`,
`amount_outstanding`.

### invoice_payments (payments against the open invoices)

| Column                 | Required | Format | Notes                                                             |
| ---------------------- | -------- | ------ | ----------------------------------------------------------------- |
| `invoice_number`       | yes      | text   | An invoice in the open invoices file (or an earlier batch).       |
| `payment_date`         | yes      | date   | Not in the future, not before the invoice.                        |
| `amount`               | yes      | money  | Above zero.                                                       |
| `payment_account_code` | no       | text   | Active cash or bank account; blank uses the primary bank account. |
| `reference`            | no       | text   | Part of the natural key with invoice, date and amount.            |

Payments dated **after** the cut-over are recorded through `invoices.recordPayment` (the invoice
is opened at its outstanding amount and the payment settles it). Payments dated **on or before** the
cut-over are already inside the outstanding amount and the bank balance, so they are never posted:
they are kept as evidence and the invoice must satisfy `total - payments <= cut-over = amount_outstanding`
(`PAYMENTS_DO_NOT_MATCH_TOTAL` otherwise).

### opening_stock

| Column      | Required | Format  | Notes                                                 |
| ----------- | -------- | ------- | ----------------------------------------------------- |
| `item_sku`  | yes      | text    | Natural key. The item is created when the SKU is new. |
| `item_name` | yes      | text    |                                                       |
| `quantity`  | yes      | integer | Whole units on hand at the cut-over date.             |
| `unit_cost` | yes      | money   | Cost per unit. Value = quantity x unit cost.          |

An existing item that already has stock is `PRODUCT_HAS_STOCK`.

Templates: `GET .../migrations/templates/:fileType`. The schema as data: `GET .../migrations/schema`.

## Mapping templates

`PUT .../migration-templates` saves a mapping (canonical field to the customer's header) per source
name and file type. An upload uses, in order: the mapping in the request, the saved template for the
batch's source name, then automatic header matching. `saveTemplate: true` on an upload saves the
mapping it used. Templates are **company scoped**: a tenant never sees another tenant's mapping, the
cross-tenant matrix stays trivially true, and a firm that migrates many clients from one system
saves it once per client (a firm-wide library is a later slice).

## Preview, rows and import keys

`POST .../migrations/preview` is a dry run (writes nothing). Uploading a file (`PUT .../files/:type`)
stores it as the batch's evidence (sha256 and the verbatim text, never logged) and creates one row per
data line. Each row gets a deterministic import key:

    sha256(companyId + 0x1F + fileType + 0x1F + normalisedNaturalKey)

(natural key = invoice number, account code, SKU and so on, trimmed, lower-cased, whitespace collapsed).
A key can be posted once per company (partial unique index on posted rows). Re-importing the same file,
or any rows with keys the company already posted, marks them `duplicate`: skipped, never posted twice.
A reversed row frees its key.

Row states: `valid`, `unresolved` (needs a decision), `excluded`, `duplicate`, `posted`, `reversed`.
A row with an error is `unresolved` until the customer resolves it (`POST .../rows/:id/resolve`):
`create_party` (unknown customer or supplier), `map_account` (unknown account), or `exclude`.
Error codes and their copy are in `client/src/locales/{en,ar}/migrationFactory.json`
(`migrationFactory.rowError.<code>`).

## Signed controls and discrepancies

The customer signs: trial balance debit total, credit total, A/R total, A/P total and stock value
(`PUT .../controls`, with who signed and when). The batch computes the same figures from its rows.
Every difference is a discrepancy naming the control, the signed (expected) figure, the computed
(actual) figure and the difference in fils:

- `tb_balanced` an unbalanced trial balance is blocked whatever was signed;
- `tb_debit_total`, `tb_credit_total`, `ar_total`, `ap_total`, `stock_value` signed against computed;
- `tb_ar_vs_documents`, `tb_ap_vs_documents`, `tb_inventory_vs_stock` the receivable, payable and
  inventory lines of the trial balance against the open invoices, bills and opening stock that carry them;
- `control_missing` a file is present but its total was not signed.

Any discrepancy blocks approval (`MIGRATION_CONTROL_TOTAL_MISMATCH`, `details.discrepancies`) and
sign-off.

## Lifecycle

`intake` -> `mapping` -> `validated` -> `draft` -> `approved` -> `posted`, or `reversed`.

1. **Intake** (`POST .../migrations`): scope, cut-over date, source name, **estimated hours**, optional
   implementation owner.
2. Upload, map, resolve, sign controls, `POST .../validate`.
3. **Draft** (`POST .../draft`): stages the plan. A draft **posts nothing**: it is rows and a plan in
   the batch tables, so it is reversible by `DELETE .../draft`. (Ledger drafts are not used: the
   documents and stock a migration creates have no draft state, and draft journals would take entry
   numbers and show in the journal.)
4. **Approval** (`POST .../approve`): needs the `migration.approve` permission, held by the company
   owner role only, and the actor must hold the owner membership and must not be firm staff. Firm
   staff are refused with `MIGRATION_APPROVER_IS_FIRM_STAFF` (403) even when they hold an owner row
   (they created the company, accepted an owner invitation, or were assigned onto an owner row).
   The test is on the person: a firm role, platform admin, membership of a firm that serves this
   company (an active `firm_client_links` row, a `firm_engagement_letters` row, a
   `firm_company_grants` row, or a member firm of staff assigned to it), a `firm_staff_assignments`
   row for the company, or a `firm_company_grants` row for it. Membership of an unrelated firm does
   not block: that person is a client here. Only the client's own owner approves. A company whose
   only owners are firm staff cannot approve until the client adds a genuine owner. Residual risk:
   a firm-staff owner could add a new owner user (an account that is not firm staff by any of the
   tests above); this check does not prevent that.
   Recorded with actor and time. Re-checks the controls.
5. **Post** (`POST .../post`), described next.
6. **Tie-out**, stored on the batch.
7. **Sign-off** (`POST .../complete`): needs a passing tie-out; records **actual hours, wait hours and
   implementation owner**.
8. **Reverse** (`POST .../reverse`, reason required) from `posted`.

The implementation owner must be a member of the company or firm staff assigned to it (or a firm
role that sees every client); any other user id, existing or not, is answered with the same 404
(`MIGRATION_OWNER_NOT_FOUND`).

## Posting

Order: opening stock, open invoices, open bills, opening trial balance, payments. Each step goes
through the existing seams; nothing writes a journal elsewhere:

| File             | Seam                                                                                    |
| ---------------- | --------------------------------------------------------------------------------------- |
| opening_stock    | `inventory.onOpeningStock` (stock in plus Dr Inventory / Cr 3040 through `postJournal`) |
| open_invoices    | migration import commit: an issued invoice at its outstanding amount, Dr A/R / Cr 3040  |
| open_bills       | migration import commit: an approved bill (`origin = import`), Dr 3040 / Cr A/P         |
| trial_balance    | migration import commit in `documents` mode: one `entry_kind = opening` journal         |
| invoice_payments | `invoices.recordPayment` (payments after the cut-over only)                             |

**No double posting.** The trial balance is posted in `documents` mode: its A/R, A/P and inventory
lines move to Opening Balance Equity (3040) because the open documents and the opening stock already
carry them, so 3040 nets to zero once every document is in. The batch checks the trial balance's
control lines against those documents before approval (`tb_*_vs_documents`).

**Atomic ownership.** Stock rows, open invoice and bill rows and payment rows are marked `posted` in
the same transaction as the write, so a failure part-way (document 5 of 10) leaves every committed
document owned by the batch. The trial balance journal is found through the batch's import jobs
(their file name carries the batch id). One batch per company may be `posting` or `reversing` at a
time (partial unique index `uq_migration_batches_active`, claim `MIGRATION_ANOTHER_BATCH_ACTIVE`).
Stock is posted under a key per row and attempt (`inventory:opening:<product>:<row>:<attempt>`), so
a re-post after an unwind posts afresh.

**Stuck batches.** The claim time (`claimed_at`) is refreshed after every step. A batch left in
`posting` or `reversing` by a restart is recovered after `MIGRATION_CLAIM_TIMEOUT_MS` (default 15
minutes) by `POST .../recover` or by the `migration.recoverStaleBatches` job (every 10 minutes): a
stalled posting is unwound back to `approved` (`MIGRATION_POST_INTERRUPTED`), a stalled reversal is
finished. A live claim is refused (`MIGRATION_CLAIM_NOT_STALE`).

If a step fails, everything the batch already posted is undone and the batch returns to `approved`
with `lastErrorCode`. Reversal does the same unwind: payments (`invoices.reversePayment`), the trial
balance journal and the document journals through `reverseBySource` (invoices through `voidInvoice`,
bills through the bill reversal), the opening stock through `inventory.onOpeningStockReversed`. A
product the batch created stays (inactive stock is zero). Before the first reversal a reversal checks
every blocker: payments recorded on the imported invoices or bills, stock that has moved since, and
a locked period on the cut-over date. Any blocker refuses the whole reversal with
`MIGRATION_UNWIND_BLOCKED` (the blockers named) and nothing is reversed. A voided imported invoice
is renamed `<number> [reversed <id>]` (the company's invoice numbers are unique even when void), so
a reversed batch can be redone under the real numbers.

## Tie-out

After posting, the batch compares the books with the signed controls and stores `tieOut` on the batch:

- opening trial balance (`server/reporting` `trialBalance`, as of the cut-over): debit and credit totals,
  and each file account's balance;
- A/R and A/P aging as of the cut-over (`agedReceivables`, `agedPayables`, the settlement rule);
- stock value of the batch's own opening movements;
- the batch's own invoices, open as of the cut-over or its last payment, equal the signed A/R less
  the payments recorded after the cut-over.

Nothing depends on today's books, so later normal activity (new invoices, stock sales) never blocks
sign-off.

`POST .../complete` re-runs it and refuses sign-off unless every check passes.

## Capacity

`estimated_hours` is recorded at intake. At completion `actual_hours`, `wait_hours` and
`implementation_owner_user_id` are recorded and `completed_at` is stamped. The read function
`migrationCapacityActuals({ from, to, companyId? })` in `server/services/migration-factory` returns
batches created and completed in the range, total estimated hours (of the completed), total actual
and wait hours, and the same per owner. The founder dashboard (C4, PR 263) can call it; this slice does
not depend on it.

## Privacy

Uploaded files and row values are never logged: log lines carry batch ids, company ids, file types,
row counts and error codes only. The source file is kept verbatim with its sha256 as the batch's own
evidence (`GET .../files/:type/evidence`, `reports.read`).

## Backups

`migration_batches`, `migration_batch_files`, `migration_batch_rows` and
`migration_mapping_templates` hold the company's own books data and the evidence behind its opening
position, so they are **in** company backups (unlike `import_jobs`, which is staging). The import jobs
a batch posts through are staging and stay excluded.

Limitation: after a restore the batch tables come back as of the backup while `import_jobs` stays as
it is now. A batch can then show `approved` while its jobs show `committed` (or the reverse). The
jobs are only a link for finding the trial balance journal and for opening-state checks; a restored
batch is reposted or reversed from its own rows, not from the jobs. Re-run validation on a restored
batch before posting it.

## Onboarding checklist (EN and AR)

`GET .../migrations/:batchId` returns `checklist`: the steps of a migration with completion state and
copy keys (`migrationFactory.checklist.<step>.title|body`). Steps: intake, sources, mapping, resolve,
controls, validate, draft, approve, post, tie_out, signoff. Copy is in
`client/src/locales/{en,ar}/migrationFactory.json`. No page ships in slice 1.

## Known gaps (slice 1)

- Historical transactions scope (refused).
- A first-party source adapter chosen from pilot demand; only the generic CSV is supported.
- Foreign-currency documents, customers/vendors/chart-of-accounts files, payments to bills.
- A firm-wide mapping template library.
- UI (the checklist and rows are API only).
- Control accounts other than A/R, A/P and inventory (VAT, payroll, GRNI) in a trial balance are
  refused when posting by the existing import validator; the batch then unwinds.

## Claim fencing, unwind guards and known gaps

- **Claim fencing.** A posting holds a claim on the batch (`status = posting`, `claimed_at`, and the
  `attempt` counter as fencing token). Every write transaction (each stock row, each imported
  document, the opening-balance journal, each payment) first runs a heartbeat `UPDATE` that matches
  only `status = posting` and the poster's `attempt`; a recovery reclaim bumps `attempt`, so a poster
  that lost its claim fails with `MIGRATION_CLAIM_LOST` (409), writes nothing further and does not
  unwind (the recoverer owns the batch). The final release to `posted` is fenced the same way, and
  `posted` is audited only when it succeeds. `MIGRATION_CLAIM_TIMEOUT_MS` is floored at 60 s outside
  `NODE_ENV=test`.
- **Tie-out errors.** If the tie-out cannot be computed after every step succeeded, the batch is
  `posted` with `lastErrorCode` set and an empty failing tie-out; sign-off recomputes it.
- **Unwind guards** mirror the void paths: invoice payments, credit notes and applied credits (the
  settlement rule), an e-invoice submission in flight, an asset-disposal invoice, bill payments and
  a non-voidable bill status, stock moved since the batch, and a locked period on any date the unwind
  posts on (cut-over, invoice, bill and payment dates). Only `PERIOD_LOCKED` counts as a lock.
- **Import job link.** Import jobs are linked to a batch by the file name `migration-batch-<id>`;
  the public import route refuses that prefix (`IMPORT_FILE_NAME_RESERVED`).
- **Known gap: opening gratuity.** The opening trial-balance commit also books the employees'
  opening end-of-service provision (`syncOpeningGratuity`, source `opening_balance`, source id the
  company id). A batch reversal does not reverse it. It cannot be unwound safely through the kernel
  today: the entries are keyed by the company, so a source-wide reversal would also undo gratuity
  booked from the employee form, and a voided entry would be replayed for the same idempotency key
  when the batch is posted again. It needs its own reversal seam in payroll; until then, review
  2036 against the employee records after a reversal.
