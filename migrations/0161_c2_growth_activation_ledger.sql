-- 0161_c2_growth_activation_ledger C2 Idempotent
CREATE TABLE IF NOT EXISTS growth_entity_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key text NOT NULL,
  event_type text NOT NULL,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  firm_id uuid REFERENCES firms(id) ON DELETE SET NULL,
  source text NOT NULL,
  source_ref text,
  occurred_at timestamp NOT NULL,
  received_at timestamp NOT NULL DEFAULT now(),
  actor text,
  correlation_id text,
  schema_version integer NOT NULL DEFAULT 1,
  environment text NOT NULL DEFAULT 'production'
);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_growth_entity_events_key ON growth_entity_events (idempotency_key);
CREATE INDEX IF NOT EXISTS idx_growth_entity_events_company ON growth_entity_events (company_id, event_type);

CREATE OR REPLACE FUNCTION growth_entity_events_no_update() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'growth_entity_events is append-only';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS growth_entity_events_append_only ON growth_entity_events;
CREATE TRIGGER growth_entity_events_append_only BEFORE UPDATE ON growth_entity_events
  FOR EACH ROW EXECUTE FUNCTION growth_entity_events_no_update();

CREATE TABLE IF NOT EXISTS growth_baseline_entities (
  company_id uuid PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  frozen_at timestamp NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS growth_entity_activations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  firm_id uuid REFERENCES firms(id) ON DELETE SET NULL,
  payment_event_id uuid NOT NULL REFERENCES growth_entity_events(id),
  action_event_id uuid NOT NULL REFERENCES growth_entity_events(id),
  activated_at timestamp NOT NULL,
  cohort text NOT NULL,
  created_at timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_growth_entity_activations_company ON growth_entity_activations (company_id);
CREATE INDEX IF NOT EXISTS idx_growth_entity_activations_activated ON growth_entity_activations (activated_at);
