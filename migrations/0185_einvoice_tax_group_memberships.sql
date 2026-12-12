-- 0185_einvoice_tax_group_memberships S9 Idempotent (#478): effective-dated registered VAT tax-group evidence.
-- New table only; no existing row is read, rewritten or deleted. One row says "this company (contact_id NULL) or this
-- contact belonged to the registered VAT tax group group_trn from effective_from to effective_to (inclusive, NULL = open)".
-- Ministerial Decision 197/2026 Art 2 excludes supplies between members of the same registered group from e-invoice
-- reporting; the app uses these rows to decide that, fail closed (no row = reporting stays mandatory). Rows are append-only
-- in spirit: ending a membership sets effective_to and ended_by, it never deletes the evidence.
-- Safe while the previous app version runs: it never reads or writes the table.
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS einvoice_tax_group_memberships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  contact_id uuid REFERENCES customer_contacts(id) ON DELETE CASCADE,
  group_trn text NOT NULL,
  effective_from date NOT NULL,
  effective_to date,
  evidence_ref text NOT NULL,
  created_by uuid,
  ended_by uuid,
  created_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT einvoice_tax_group_memberships_range_check
    CHECK (effective_to IS NULL OR effective_to >= effective_from)
);
CREATE INDEX IF NOT EXISTS idx_einvoice_tax_group_memberships_company
  ON einvoice_tax_group_memberships (company_id, contact_id);
