-- 0168_b3_migration_factory B3 Idempotent
-- B3 migration factory (slice 1): migration batches with their source files (evidence), rows with
-- deterministic import keys, and saved column mapping templates. The tables carry the company's
-- own books data, so they are part of company backups.

CREATE TABLE IF NOT EXISTS migration_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  scope text NOT NULL,
  status text NOT NULL DEFAULT 'intake',
  source_name text NOT NULL DEFAULT 'generic',
  cut_over_date date NOT NULL,
  estimated_hours numeric(7, 2),
  implementation_owner_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  actual_hours numeric(7, 2),
  wait_hours numeric(7, 2),
  completed_at timestamp,
  completed_by uuid REFERENCES users(id) ON DELETE SET NULL,
  controls jsonb,
  computed_totals jsonb,
  discrepancies jsonb NOT NULL DEFAULT '[]'::jsonb,
  draft_plan jsonb,
  drafted_at timestamp,
  drafted_by uuid REFERENCES users(id) ON DELETE SET NULL,
  approved_by uuid REFERENCES users(id) ON DELETE SET NULL,
  approved_at timestamp,
  posted_by uuid REFERENCES users(id) ON DELETE SET NULL,
  posted_at timestamp,
  tie_out jsonb,
  reversed_by uuid REFERENCES users(id) ON DELETE SET NULL,
  reversed_at timestamp,
  reverse_reason text,
  last_error_code text,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now()
);
-- claimed_at: when the batch entered posting/reversing (a stale claim can be recovered);
-- attempt: counts posting attempts so each attempt posts its stock under its own key.
ALTER TABLE migration_batches ADD COLUMN IF NOT EXISTS claimed_at timestamp;
ALTER TABLE migration_batches ADD COLUMN IF NOT EXISTS attempt integer NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_migration_batches_company ON migration_batches (company_id, status);
-- One batch per company may post or reverse at a time.
CREATE UNIQUE INDEX IF NOT EXISTS uq_migration_batches_active
  ON migration_batches (company_id) WHERE status IN ('posting', 'reversing');
CREATE INDEX IF NOT EXISTS idx_migration_batches_completed ON migration_batches (completed_at);
CREATE TABLE IF NOT EXISTS migration_batch_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  batch_id uuid NOT NULL REFERENCES migration_batches(id) ON DELETE CASCADE,
  file_type text NOT NULL,
  file_name text,
  content_sha256 text NOT NULL,
  content text NOT NULL,
  byte_size integer NOT NULL DEFAULT 0,
  row_count integer NOT NULL DEFAULT 0,
  mapping jsonb NOT NULL DEFAULT '{}'::jsonb,
  headers jsonb NOT NULL DEFAULT '[]'::jsonb,
  issues jsonb NOT NULL DEFAULT '[]'::jsonb,
  uploaded_by uuid REFERENCES users(id) ON DELETE SET NULL,
  uploaded_at timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_migration_batch_files_type
  ON migration_batch_files (batch_id, file_type);
CREATE TABLE IF NOT EXISTS migration_batch_rows (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  batch_id uuid NOT NULL REFERENCES migration_batches(id) ON DELETE CASCADE,
  file_type text NOT NULL,
  row_no integer NOT NULL,
  import_key text NOT NULL,
  natural_key text NOT NULL,
  status text NOT NULL DEFAULT 'valid',
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  errors jsonb NOT NULL DEFAULT '[]'::jsonb,
  resolution jsonb,
  posted_ref jsonb,
  posted_at timestamp
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_migration_batch_rows_posted_key
  ON migration_batch_rows (company_id, import_key) WHERE status = 'posted';
CREATE INDEX IF NOT EXISTS idx_migration_batch_rows_batch
  ON migration_batch_rows (batch_id, file_type, row_no);
CREATE INDEX IF NOT EXISTS idx_migration_batch_rows_company_key
  ON migration_batch_rows (company_id, import_key);
CREATE TABLE IF NOT EXISTS migration_mapping_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  source_name text NOT NULL,
  file_type text NOT NULL,
  mapping jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_migration_mapping_templates
  ON migration_mapping_templates (company_id, source_name, file_type);
