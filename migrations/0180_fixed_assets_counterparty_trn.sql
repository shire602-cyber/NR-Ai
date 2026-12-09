-- 0180_fixed_assets_counterparty_trn W3-D Idempotent (T-471b: FAF fixed-asset counterparty TRN snapshot)
-- Snapshot of the counterparty taken when the transaction happens, so a filed FAF never changes when a
-- contact or vendor is later renamed, edited or deleted: buyer for a cash disposal, supplier for a
-- paid acquisition (capitalisation). The FAF reads these columns only, never the live contact or vendor.
-- Existing rows stay NULL (no backfill). Additive nullable columns; the ids carry no foreign key on
-- purpose, the snapshot must survive deletion of the contact or vendor.

ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS buyer_contact_id uuid;
ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS buyer_trn text;
ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS supplier_vendor_id uuid;
ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS supplier_name text;
ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS supplier_trn text;
