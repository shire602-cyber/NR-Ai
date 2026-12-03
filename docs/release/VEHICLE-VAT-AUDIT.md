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

- Bills with `recoverable_vat_base` below the document VAT (base currency) whose lines (or bill
  category) matched the old pattern but not the personal-use rule.
- Receipts whose `receipt_vat_treatments` carry the label "Motor vehicle for personal use: input
  VAT blocked (Art. 53)" on a line that matches the same test.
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
