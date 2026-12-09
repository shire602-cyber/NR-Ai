-- 0182_vendor_debit_notes_vat_registered W3-B Idempotent (T-770: VAT registration status snapshot on stand-alone debit notes)
-- A stand-alone supplier debit note (no bill) now records, at posting, whether input VAT was recoverable
-- (company registered and the note not dated before its registration date). The T-696 audit reads this
-- instead of the company's current setting. NULL = legacy row or a note linked to a bill: unchanged behaviour.
ALTER TABLE vendor_debit_notes ADD COLUMN IF NOT EXISTS vat_registered_at_posting boolean;
