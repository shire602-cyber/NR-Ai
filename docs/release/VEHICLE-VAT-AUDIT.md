# Vehicle input-VAT audit (T-352)

Until T-347 (PR #663) the built-in input-VAT rule blocked recovery on any account or category
named like a motor vehicle ("Motor Vehicles", the seeded account 1250, "motor car"). Art. 53 blocks
only vehicles available for personal use. Recovery is frozen when a document is posted, so earlier
bills and receipts keep an understated Box 9 and an overstated asset cost. The audit lists them. It
does not correct anything; the owner decides how to correct.

## Run

```
DATABASE_URL=postgres://... npx tsx scripts/ops/vehicle-vat-audit.ts [--company <id>] [--json-only]
```

- No `--company`: every company. With it: that company only (an empty result is still printed).
- Stdout is JSON; a short summary goes to stderr (`--json-only` drops it).
- Every query runs in a `BEGIN READ ONLY` transaction that is rolled back. Nothing is written.
  Use a read replica or a restored copy for large tenants if you prefer.

## What it lists

- Bills with `recoverable_vat_base` below the document VAT (base currency, using the bill
  exchange rate only when the bill currency differs from the company base currency) and no
  bill-level recovery percentage below 100. Each bill is classified on the union of: the non-VAT
  debit accounts of its current, unreversed journal; the accounts set on its lines; and the
  vendor's default expense account when a line has none. Recovery is decided on the line's resolved
  account, but a stocked product line is then re-debited to Inventory/GRNI/COGS, so the journal
  alone would miss a stocked line booked on "Motor Vehicles"; the line account catches it. The
  bill category text is checked as its own component (`matchedByCategory`), and `accounts` lists
  only accounts whose own code or name matched. The category-to-account map is not replicated (it
  never targets a vehicle account). A bill below full recovery that no component explains (an old
  vehicle match, entertainment or a company rule) is listed under `unclassifiable` with a reason
  for hand review.
- Posted receipts whose `receipt_vat_treatments` carry the label "Motor vehicle for personal use:
  input VAT blocked (Art. 53)" on any line (not only the first) that matches the same test.
- Components covered by an explicit company recovery rule are skipped (the company rule governed).

Each row: document id, number, counterparty, date, month period, VAT blocked (stored figures,
document level, base currency), flagged accounts, `periodLocked` (a locked `month_end_close` covers
the date), `inFiledVatReturn` plus `vatReturnIds` (own-company return with status submitted, filed,
paid, accepted or amended covering the date; group filings are not resolved here), and
`alsoHasLegitimatelyBlockedLines` (the document also holds genuine personal-use lines, so only
part of the blocked VAT is wrong).

Fiscal-year hard closes are not checked. After #663 merges, switch the classifier in
`scripts/ops/vehicle-vat-classify.ts` to import `isPersonalUseVehicle` from
`server/tax/vat-recovery.ts`.

## Caveats

- The SQL has only been run against the PGlite test harness (`tests/db/t352-vehicle-vat-audit.test.ts`),
  never against production data. The first run must be on a restored copy or a replica.
- Classification uses today's account names, bill category and company recovery rules, not the ones
  in force at posting time. A renamed account or a rule added later can hide or add a row.
- The summary on stderr prints totals per company in that company's base currency; amounts in
  different base currencies are never added together.
