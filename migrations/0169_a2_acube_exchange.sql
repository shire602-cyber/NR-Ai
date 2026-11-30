-- 0169_a2_acube_exchange A2 Idempotent
-- A2 (A-Cube exchange, slice 1): per-legal-entity lifecycle history, per-document exchange
-- evidence with four independently timestamped status tracks, and an append-only observation log.
-- NOTE: other branches hold 0164-0167; this file is re-sequenced when those merge.

-- Lifecycle history: append-only. The current state of an entity is its latest row.
CREATE TABLE IF NOT EXISTS einvoice_lifecycle_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq bigint GENERATED ALWAYS AS IDENTITY,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  provider text NOT NULL,
  environment text NOT NULL,
  from_state text,
  to_state text NOT NULL,
  actor_user_id uuid,
  actor_label text,
  reason text NOT NULL,
  evidence jsonb,
  created_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT einvoice_lifecycle_to_state_check CHECK (to_state IN (
    'onboarding_requested', 'identity_checked', 'partner_linked',
    'sandbox_verified', 'production_enabled', 'suspended')),
  CONSTRAINT einvoice_lifecycle_seq_unique UNIQUE (seq)
);
CREATE INDEX IF NOT EXISTS idx_einvoice_lifecycle_entity
  ON einvoice_lifecycle_events (company_id, provider, environment, seq);

-- Exchange evidence: one row per outbound document revision or inbound document.
CREATE TABLE IF NOT EXISTS einvoice_exchange_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  direction text NOT NULL,
  provider text NOT NULL,
  environment text NOT NULL,
  invoice_id uuid,
  inbound_document_id uuid,
  document_number text NOT NULL,
  document_type text,
  document_version integer NOT NULL DEFAULT 1,
  referenced_document_number text,
  provider_document_id text,
  provider_legal_entity_id text,
  supplier_participant_id text,
  recipient_participant_id text,
  source_sha256 text NOT NULL,
  source_archive_id uuid REFERENCES einvoice_archive(id),
  validation_state text NOT NULL DEFAULT 'pending',
  validation_raw text,
  validation_observed_at timestamp,
  validation_at timestamp,
  dispatch_state text NOT NULL DEFAULT 'not_sent',
  dispatch_raw text,
  dispatch_observed_at timestamp,
  dispatch_at timestamp,
  buyer_delivery_state text NOT NULL DEFAULT 'pending',
  buyer_delivery_raw text,
  buyer_delivery_observed_at timestamp,
  buyer_delivery_at timestamp,
  reporting_state text NOT NULL DEFAULT 'pending',
  reporting_raw text,
  reporting_observed_at timestamp,
  reporting_at timestamp,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT einvoice_exchange_direction_check CHECK (direction IN ('outbound', 'inbound'))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_einvoice_exchange_outbound_version
  ON einvoice_exchange_documents (company_id, invoice_id, document_version)
  WHERE invoice_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_einvoice_exchange_provider_document
  ON einvoice_exchange_documents (provider, environment, direction, provider_document_id)
  WHERE provider_document_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_einvoice_exchange_inbound_document
  ON einvoice_exchange_documents (inbound_document_id)
  WHERE inbound_document_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_einvoice_exchange_company
  ON einvoice_exchange_documents (company_id, direction, created_at);

-- Observation log: every status word a provider (or this app) reported, in arrival order.
CREATE TABLE IF NOT EXISTS einvoice_exchange_observations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  exchange_document_id uuid NOT NULL REFERENCES einvoice_exchange_documents(id) ON DELETE CASCADE,
  track text NOT NULL,
  raw_status text,
  state text NOT NULL,
  meaning text NOT NULL,
  source text NOT NULL,
  observed_at timestamp,
  recorded_at timestamp NOT NULL DEFAULT now(),
  applied boolean NOT NULL DEFAULT true,
  dedupe_key text NOT NULL,
  note text,
  CONSTRAINT einvoice_exchange_observation_track_check CHECK (
    track IN ('validation', 'dispatch', 'buyer_delivery', 'reporting')),
  CONSTRAINT einvoice_exchange_observation_dedupe UNIQUE (exchange_document_id, track, dedupe_key)
);
CREATE INDEX IF NOT EXISTS idx_einvoice_exchange_observations_doc
  ON einvoice_exchange_observations (exchange_document_id, recorded_at);

-- Append-only guards. A DELETE is allowed only when the owning company itself is being removed
-- (the cascade runs after the company row is gone).
CREATE OR REPLACE FUNCTION einvoice_append_only_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
  END IF;
  IF EXISTS (SELECT 1 FROM companies WHERE id = OLD.company_id) THEN
    RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS einvoice_lifecycle_events_append_only ON einvoice_lifecycle_events;
CREATE TRIGGER einvoice_lifecycle_events_append_only BEFORE UPDATE OR DELETE
  ON einvoice_lifecycle_events FOR EACH ROW EXECUTE FUNCTION einvoice_append_only_guard();
DROP TRIGGER IF EXISTS einvoice_exchange_observations_append_only ON einvoice_exchange_observations;
CREATE TRIGGER einvoice_exchange_observations_append_only BEFORE UPDATE OR DELETE
  ON einvoice_exchange_observations FOR EACH ROW EXECUTE FUNCTION einvoice_append_only_guard();

-- Exchange documents: identity and source evidence never change; partner and participant ids
-- may be set once (null to a value) and are then fixed. Track columns stay writable.
CREATE OR REPLACE FUNCTION einvoice_exchange_document_guard() RETURNS trigger AS $$
DECLARE
  archive_hash text;
  archive_company uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.direction IS DISTINCT FROM OLD.direction
       OR NEW.provider IS DISTINCT FROM OLD.provider
       OR NEW.environment IS DISTINCT FROM OLD.environment
       OR NEW.invoice_id IS DISTINCT FROM OLD.invoice_id
       OR NEW.inbound_document_id IS DISTINCT FROM OLD.inbound_document_id
       OR NEW.document_number IS DISTINCT FROM OLD.document_number
       OR NEW.document_version IS DISTINCT FROM OLD.document_version
       OR NEW.referenced_document_number IS DISTINCT FROM OLD.referenced_document_number
       OR NEW.source_sha256 IS DISTINCT FROM OLD.source_sha256
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'einvoice_exchange_documents identity and source evidence are immutable';
    END IF;
    IF (OLD.provider_document_id IS NOT NULL AND NEW.provider_document_id IS DISTINCT FROM OLD.provider_document_id)
       OR (OLD.provider_legal_entity_id IS NOT NULL AND NEW.provider_legal_entity_id IS DISTINCT FROM OLD.provider_legal_entity_id)
       OR (OLD.supplier_participant_id IS NOT NULL AND NEW.supplier_participant_id IS DISTINCT FROM OLD.supplier_participant_id)
       OR (OLD.recipient_participant_id IS NOT NULL AND NEW.recipient_participant_id IS DISTINCT FROM OLD.recipient_participant_id)
       OR (OLD.source_archive_id IS NOT NULL AND NEW.source_archive_id IS DISTINCT FROM OLD.source_archive_id) THEN
      RAISE EXCEPTION 'einvoice_exchange_documents partner and participant ids are set once';
    END IF;
  END IF;
  IF NEW.source_archive_id IS NOT NULL THEN
    SELECT sha256, company_id INTO archive_hash, archive_company
      FROM einvoice_archive WHERE id = NEW.source_archive_id;
    IF archive_hash IS DISTINCT FROM NEW.source_sha256 OR archive_company IS DISTINCT FROM NEW.company_id THEN
      RAISE EXCEPTION 'einvoice_exchange_documents source does not match its archive entry';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS einvoice_exchange_documents_guard ON einvoice_exchange_documents;
CREATE TRIGGER einvoice_exchange_documents_guard BEFORE INSERT OR UPDATE
  ON einvoice_exchange_documents FOR EACH ROW EXECUTE FUNCTION einvoice_exchange_document_guard();

-- Exchange documents are evidence: a DELETE is refused unless the owning company is being removed.
DROP TRIGGER IF EXISTS einvoice_exchange_documents_no_delete ON einvoice_exchange_documents;
CREATE TRIGGER einvoice_exchange_documents_no_delete BEFORE DELETE
  ON einvoice_exchange_documents FOR EACH ROW EXECUTE FUNCTION einvoice_append_only_guard();

-- Observations the exchange evidence write missed (open ones: reconciled_at IS NULL; nothing reads
-- them automatically yet).
CREATE TABLE IF NOT EXISTS einvoice_exchange_missed_observations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  invoice_id uuid,
  inbound_document_id uuid,
  operation text NOT NULL,
  provider_status text,
  observed_at timestamp,
  error text,
  created_at timestamp NOT NULL DEFAULT now(),
  reconciled_at timestamp
);
CREATE INDEX IF NOT EXISTS idx_einvoice_exchange_missed_open
  ON einvoice_exchange_missed_observations (company_id, reconciled_at);

-- Provider event retry accounting: waits (onboarding, configuration) never spend the dead-letter
-- budget, only real failures do; a legacy inbound recheck keeps its marker through death and requeue.
ALTER TABLE einvoice_provider_events ADD COLUMN IF NOT EXISTS failures integer NOT NULL DEFAULT 0;
ALTER TABLE einvoice_provider_events ADD COLUMN IF NOT EXISTS legacy_recheck boolean NOT NULL DEFAULT false;
UPDATE einvoice_provider_events SET legacy_recheck = true
  WHERE legacy_recheck = false
    AND last_error LIKE 'Legacy inbound receipt requires reconciliation%';

-- A received document whose supplier endpoint was missing or in a TRN-equivalent form is stored
-- and flagged (returned by the inbound list API) instead of being refused.
ALTER TABLE einvoice_inbound_documents ADD COLUMN IF NOT EXISTS participant_flag text;
