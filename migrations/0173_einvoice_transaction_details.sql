-- 0173_einvoice_transaction_details W4-A Idempotent (T-202b: e-invoice transaction details on invoices)
-- Nullable jsonb holding free-trade-zone / disclosed-agent details. No backfill, no default.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS einvoice_transaction jsonb;
