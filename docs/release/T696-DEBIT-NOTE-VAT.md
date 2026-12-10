# T-696 / T-697: debit notes that credited Input VAT 1050

Before T-615 a supplier debit note issued by a company that is not VAT registered credited Input VAT
1050 (reversing VAT the company never recovered) instead of crediting the VAT back to the cost
lines. T-615 fixed new notes. This script finds the old ones. Script: `scripts/ops/t696-debit-note-vat-audit.ts`
(queries in `t696-queries.ts`, apply step in `t696-apply.ts`).

## What it finds

Section 1 (T-696, `t696NotRegistered`): posted, not voided debit notes whose live journal entry (source
`vendor_debit_note`, not reversed) has a net credit on the company's input VAT accounts
(`is_vat_account` and `vat_type = 'input'`, 1050 by default), for a company whose
`tax_registration_type` is "Non-registered", and which are either stand-alone or linked to a bill
whose live entry carries no VAT. Output per company: note count and total (fils and AED), and per
note: id, number, date, entry id, the amount and the cost accounts it should have gone to. Notes
already corrected by this script are netted out.

Section "bill recovered VAT: review" (`billRecoveredVatReview`): the company is "Non-registered" now,
but the linked bill's live entry did debit input VAT (it was registered when the bill posted).
Since T-615 a linked note mirrors its bill, so the note's 1050 credit is correct and correcting it
would strand the bill's 1050 debit. Listed only, never applied.

Section 2 ("T-697, date-aware", `t697DateAware`): a company that is registered now, with a note dated
before `tax_registration_date`. Listed only.

A note whose cost line is an inventory / control account, or the cost account of a fixed asset (the
asset would need re-costing), or that carries reverse-charge output VAT, still gets a printed plan
but is marked review-by-hand and skipped by `--apply`.

## Run (read only)

```
DATABASE_URL=<read replica or restored backup> npx tsx scripts/ops/t696-debit-note-vat-audit.ts [--company <id>] [--json-only]
```

The raw SQL is printed on stderr so it can be run in psql (`$1` company id or NULL, `$2`
`'unregistered'`, `'bill_recovered'` or `'dated'`). Everything runs in a `READ ONLY` transaction that
is rolled back. Prefer a restored backup first (see DEPLOY-RUNBOOK.md); never point it at production
without the owner's say-so.

`--plan` additionally prints, per note, the proposed correcting entry: Dr each input VAT account /
Cr each cost account pro rata to what the note credited it (largest remainder, so the credits add
back exactly), dated the note's date. Nothing is written.

## Apply (owner / tax adviser decides first)

```
DATABASE_URL=... npx tsx scripts/ops/t696-debit-note-vat-audit.ts --apply --confirm-t696 --company <id> --actor <user-id> [--zero-recoverable]
```

Needs `--confirm-t696`, an explicit `--company`, and `--actor`, a user who is a member of that
company. It posts one entry per note through the ledger kernel (`postJournal` in `withLedgerTx`),
source `vendor_debit_note_vat_fix`, idempotency key `t696_vendor_debit_note_vat:<note id>`. Inside the
transaction the note row is locked and the finding recomputed, so a note voided or changed since the
plan is skipped. Nothing is deleted; the original entry stays. A second run reports
`already_corrected` and writes nothing; if the earlier correction was reversed it reports `failed`
and the note is handled by hand. Take a backup first.

Caveats:

- Period lock: the correction is dated on the note date. If that period is locked (or inside a filed
  VAT return) the kernel refuses that note and the run reports it as `failed`; the other notes still
  post. Handle those by hand, dated in the first open period, after the adviser agrees.
- `vendor_debit_notes.recoverable_vat_amount` (adviser decision): the VAT engine reports a note's
  recoverable VAT in Box 9/10 from that column, not from the journal. If a return is ever computed
  over that note's date (for example after a later registration) the unchanged column reports input
  VAT the company never recovered, and the VAT-to-GL reconciliation shows an unexplained
  `vendor_debit_note_vat_fix` difference. `--zero-recoverable` sets the column to 0 in the same
  transaction as the correction (company-scoped update through the ledger transaction). Without the
  flag it is left alone. Decide with the adviser before running.
- Section 2 (T-697) and the bill-recovered section are tax decisions and are not applied here.
- Voiding a debit note also reverses its correction (`voidDebitNote` reverses source
  `vendor_debit_note_vat_fix` in the same transaction as the note's own entry), so a corrected note
  can be voided safely.
- The audit selects `vendor_debit_notes.vat_registered_at_posting`, so migration 0182 must be applied
  before it runs. Notes posted after 0182 (stand-alone, or linked to a bill with no live posting) use
  that posting-time snapshot. Legacy NULL rows (and linked notes mirroring a live bill posting) still
  fall back to today's registration flag: for those the adviser must confirm per company that its
  registration never changed before applying. The per-note output shows
  `billId` (null for stand-alone).
- `--zero-recoverable` also applies to a note already corrected by an earlier run, and writes an audit
  row (`debit_note.zero_recoverable_vat`) in the same transaction.
