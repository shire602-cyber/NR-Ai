-- 0181_payroll_items_overtime_basis W3-D Idempotent (T-753: payroll overtime basis stored at calculation)
-- Overtime hours are priced on the unprorated monthly basic in base currency. That basis is now kept on
-- the item when the run is calculated, with the manual overtime amount kept apart from the hours pay.
-- An item edit never re-prices on a later salary or FX rate; a recalculation re-prices the hours on the
-- current basic and rate and keeps the manual amount.
-- Amounts are integer fils. Existing rows stay NULL (no backfill) and keep the previous behaviour of
-- deriving the basis from the employee's current salary. Additive nullable columns, metadata-only.

ALTER TABLE payroll_items ADD COLUMN IF NOT EXISTS overtime_basis_fils bigint;
ALTER TABLE payroll_items ADD COLUMN IF NOT EXISTS overtime_manual_fils bigint;
