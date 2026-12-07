# T-696 / T-697: debit notes that credited Input VAT 1050

Before T-615 a supplier debit note issued by a company that is not VAT registered credited Input VAT
1050 (reversing VAT the company never recovered) instead of crediting the VAT back to the cost
lines. T-615 fixed new notes. This script finds the old ones. Script: `scripts/ops/t696-debit-note-vat-audit.ts`
(queries in `t696-queries.ts`, apply step in `t696-apply.ts`).

## What it finds

Section 1 (T-696): posted, not voided debit notes whose live journal entry (source `vendor_debit_note`,
not reversed) has a net credit on the company's 1050 account, for a company whose
`tax_registration_type` is "Non-registered". Output per company: note count and total 1050 credit
(fils and AED), and per note: id, number, date, entry id, the 1050 amount and the cost accounts it
should have gone to. Notes already corrected by this script are netted out.

Section 2 ("T-697, date-aware"): the same shape for a company that is registered now, where the note
is dated before `tax_registration_date`. These are only listed; the script never corrects them.

## Run (read only)

```
DATABASE_URL=<read replica or restored backup> npx tsx scripts/ops/t696-debit-note-vat-audit.ts [--company <id>] [--json-only]
```

The raw SQL is printed on stderr so it can be run in psql (`$1` company id or NULL, `$2`
`'unregistered'` or `'dated'`). Everything runs in a `READ ONLY` transaction that is rolled back.
Prefer a restored backup first (see DEPLOY-RUNBOOK.md); never point it at production without the
owner's say-so.

`--plan` additionally prints, per note, the proposed correcting entry: Dr 1050 X / Cr each cost
account pro rata to what the note credited it (largest remainder, so the credits add back to X),
dated the note's date. A reverse-charge note, or one with no cost line, is marked "review by hand".
Nothing is written.

## Apply (owner / tax adviser decides first)

```
DATABASE_URL=... npx tsx scripts/ops/t696-debit-note-vat-audit.ts --apply --confirm-t696 --company <id> --actor <user-id>
```

Needs `--confirm-t696`, an explicit `--company` and the acting user. It posts one entry per note
through the ledger kernel (`postJournal` in `withLedgerTx`), source `vendor_debit_note_vat_fix`,
idempotency key `t696_vendor_debit_note_vat:<note id>`. Nothing is deleted or updated; the original
entry stays. A second run replays and writes nothing. Take a backup first.

Caveats:

- Period lock: the correction is dated on the note date. If that period is locked (or inside a filed
  VAT return) the kernel refuses that note and the run reports it as `failed`; the other notes still
  post. Handle those by hand, dated in the first open period, after the adviser agrees.
- The note row (`vendor_debit_notes.recoverable_vat_amount`) is not changed; it is not read by the
  ledger and an unregistered company files no VAT 201.
- Section 2 (T-697) is a tax decision (registration date vs. note date) and is not applied here.
