-- 0165_c1_growth_prospect_capture C1 Idempotent
-- NR commercial pipeline: prospects (legal entities), contacts, channel touches (UNIQUE source +
-- external id), append-only stage history, dedupe review queue, suppressions, sync cursors and the
-- failed-sync queue. NR platform-internal; nothing here grants company access.

CREATE TABLE IF NOT EXISTS growth_prospects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_name text NOT NULL,
  legal_name_normalized text NOT NULL,
  jurisdiction text,
  jurisdiction_normalized text,
  licence_id text,
  licence_id_normalized text,
  trn text,
  language text NOT NULL DEFAULT 'en',
  current_software text,
  size_band text,
  original_source text NOT NULL,
  partner_firm_id uuid REFERENCES firms(id) ON DELETE SET NULL,
  partner_ref text,
  owner_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  next_action text,
  next_action_due text,
  stage text NOT NULL DEFAULT 'new',
  loss_reason text,
  consent_state text NOT NULL DEFAULT 'none',
  suppressed_at timestamp,
  linked_company_id uuid REFERENCES companies(id) ON DELETE SET NULL,
  merged_into_id uuid REFERENCES growth_prospects(id),
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT growth_prospects_stage_check CHECK (stage IN
    ('new', 'qualified', 'demo_held', 'scoped', 'accepted', 'payment_cleared', 'activated', 'lost')),
  CONSTRAINT growth_prospects_source_check CHECK (original_source IN
    ('abc_crm', 'nr_referral', 'practice_referral', 'funnelloop', 'inbound_form', 'direct', 'csv_import')),
  CONSTRAINT growth_prospects_language_check CHECK (language IN ('en', 'ar')),
  CONSTRAINT growth_prospects_consent_check CHECK (consent_state IN ('none', 'opted_in', 'opted_out')),
  CONSTRAINT growth_prospects_loss_reason_check CHECK (stage <> 'lost' OR coalesce(loss_reason, '') <> '')
);
CREATE INDEX IF NOT EXISTS idx_growth_prospects_name ON growth_prospects (legal_name_normalized);
CREATE INDEX IF NOT EXISTS idx_growth_prospects_stage ON growth_prospects (stage);
CREATE INDEX IF NOT EXISTS idx_growth_prospects_owner ON growth_prospects (owner_user_id);
CREATE INDEX IF NOT EXISTS idx_growth_prospects_due ON growth_prospects (next_action_due);
-- One live prospect per strong key (merged rows keep their keys as history).
CREATE UNIQUE INDEX IF NOT EXISTS uniq_growth_prospects_licence
  ON growth_prospects (jurisdiction_normalized, licence_id_normalized)
  WHERE licence_id_normalized IS NOT NULL AND jurisdiction_normalized IS NOT NULL AND merged_into_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_growth_prospects_trn
  ON growth_prospects (trn) WHERE trn IS NOT NULL AND merged_into_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_growth_prospects_company
  ON growth_prospects (linked_company_id) WHERE linked_company_id IS NOT NULL AND merged_into_id IS NULL;

-- The original source never changes once set, including through merges.
CREATE OR REPLACE FUNCTION growth_prospects_original_source_immutable() RETURNS trigger AS $$
BEGIN
  IF NEW.original_source IS DISTINCT FROM OLD.original_source THEN
    RAISE EXCEPTION 'growth_prospects.original_source is immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS growth_prospects_original_source_guard ON growth_prospects;
CREATE TRIGGER growth_prospects_original_source_guard BEFORE UPDATE ON growth_prospects
  FOR EACH ROW EXECUTE FUNCTION growth_prospects_original_source_immutable();

CREATE TABLE IF NOT EXISTS growth_prospect_contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  prospect_id uuid NOT NULL REFERENCES growth_prospects(id),
  full_name text,
  email text,
  email_normalized text,
  phone text,
  phone_normalized text,
  role text,
  language text,
  consent_state text NOT NULL DEFAULT 'none',
  consent_at timestamp,
  consent_source text,
  suppressed_at timestamp,
  created_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT growth_prospect_contacts_consent_check CHECK (consent_state IN ('none', 'opted_in', 'opted_out'))
);
CREATE INDEX IF NOT EXISTS idx_growth_prospect_contacts_prospect ON growth_prospect_contacts (prospect_id);
CREATE INDEX IF NOT EXISTS idx_growth_prospect_contacts_email ON growth_prospect_contacts (email_normalized);

CREATE TABLE IF NOT EXISTS growth_prospect_touches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  prospect_id uuid NOT NULL REFERENCES growth_prospects(id),
  ingested_prospect_id uuid NOT NULL,
  contact_id uuid REFERENCES growth_prospect_contacts(id),
  source text NOT NULL,
  external_id text NOT NULL,
  received_at timestamp NOT NULL,
  payload_hash text NOT NULL,
  payload jsonb,
  is_primary boolean NOT NULL DEFAULT false,
  created_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT growth_prospect_touches_source_check CHECK (source IN
    ('abc_crm', 'nr_referral', 'practice_referral', 'funnelloop', 'inbound_form', 'direct', 'csv_import'))
);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_growth_prospect_touches_source_external
  ON growth_prospect_touches (source, external_id);
CREATE INDEX IF NOT EXISTS idx_growth_prospect_touches_prospect ON growth_prospect_touches (prospect_id);

CREATE TABLE IF NOT EXISTS growth_prospect_stage_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  prospect_id uuid NOT NULL REFERENCES growth_prospects(id),
  from_stage text,
  to_stage text NOT NULL,
  reason text,
  derived boolean NOT NULL DEFAULT false,
  actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  occurred_at timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_growth_prospect_stage_history_prospect
  ON growth_prospect_stage_history (prospect_id, occurred_at);

CREATE OR REPLACE FUNCTION growth_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS growth_prospect_stage_history_append_only ON growth_prospect_stage_history;
CREATE TRIGGER growth_prospect_stage_history_append_only
  BEFORE UPDATE OR DELETE ON growth_prospect_stage_history
  FOR EACH ROW EXECUTE FUNCTION growth_append_only();

CREATE TABLE IF NOT EXISTS growth_prospect_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  prospect_id uuid NOT NULL REFERENCES growth_prospects(id),
  candidate_prospect_id uuid NOT NULL REFERENCES growth_prospects(id),
  match_kind text NOT NULL,
  score integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'open',
  note text,
  resolved_by uuid REFERENCES users(id) ON DELETE SET NULL,
  resolved_at timestamp,
  created_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT growth_prospect_reviews_status_check CHECK (status IN ('open', 'merged', 'kept_separate', 'superseded'))
);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_growth_prospect_reviews_pair
  ON growth_prospect_reviews (prospect_id, candidate_prospect_id);
CREATE INDEX IF NOT EXISTS idx_growth_prospect_reviews_status ON growth_prospect_reviews (status);

CREATE TABLE IF NOT EXISTS growth_suppressions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  contact_id uuid REFERENCES growth_prospect_contacts(id),
  prospect_id uuid REFERENCES growth_prospects(id),
  email_normalized text,
  phone_normalized text,
  scope text NOT NULL DEFAULT 'all',
  reason text,
  source text NOT NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_growth_suppressions_contact ON growth_suppressions (contact_id);
CREATE INDEX IF NOT EXISTS idx_growth_suppressions_prospect ON growth_suppressions (prospect_id);
CREATE INDEX IF NOT EXISTS idx_growth_suppressions_email ON growth_suppressions (email_normalized);
DROP TRIGGER IF EXISTS growth_suppressions_append_only ON growth_suppressions;
CREATE TRIGGER growth_suppressions_append_only BEFORE UPDATE OR DELETE ON growth_suppressions
  FOR EACH ROW EXECUTE FUNCTION growth_append_only();

CREATE TABLE IF NOT EXISTS growth_sync_cursors (
  adapter text NOT NULL,
  scope text NOT NULL DEFAULT 'default',
  cursor text,
  checkpoint_at timestamp NOT NULL DEFAULT now(),
  last_run_stats jsonb,
  PRIMARY KEY (adapter, scope)
);

CREATE TABLE IF NOT EXISTS growth_sync_failures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  adapter text NOT NULL,
  source text NOT NULL,
  external_id text NOT NULL,
  payload jsonb NOT NULL,
  error_code text NOT NULL,
  error_message text,
  attempts integer NOT NULL DEFAULT 1,
  next_attempt_at timestamp,
  status text NOT NULL DEFAULT 'pending',
  replayed_at timestamp,
  replayed_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT growth_sync_failures_status_check CHECK (status IN ('pending', 'resolved', 'dead'))
);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_growth_sync_failures_event
  ON growth_sync_failures (adapter, source, external_id);
CREATE INDEX IF NOT EXISTS idx_growth_sync_failures_status ON growth_sync_failures (status);
