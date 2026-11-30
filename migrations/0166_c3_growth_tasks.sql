-- 0166_c3_growth_tasks C3 Idempotent
-- Accountable acquisition tasks: one durable business key per task, owner, due date, retry state and
-- an append-only event trail that is the visible completion record. NR platform-internal; nothing
-- here sends a message (the dispatch gate only records blocked attempts).

CREATE TABLE IF NOT EXISTS growth_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_key text NOT NULL,
  kind text NOT NULL,
  company_id uuid REFERENCES companies(id) ON DELETE SET NULL,
  prospect_id uuid REFERENCES growth_prospects(id),
  owner_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  due_at timestamp NOT NULL,
  status text NOT NULL DEFAULT 'open',
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamp,
  last_error text,
  completed_at timestamp,
  completed_by uuid REFERENCES users(id) ON DELETE SET NULL,
  outcome text,
  note text,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT growth_tasks_kind_check CHECK (kind IN
    ('setup_24h', 'migration_escalation_d7', 'support_check_d14', 'close_referral_d30',
     'renewal_review_d45', 'followup_1bd')),
  CONSTRAINT growth_tasks_status_check CHECK (status IN
    ('open', 'in_progress', 'done', 'cancelled', 'skipped_not_applicable', 'dead')),
  CONSTRAINT growth_tasks_subject_check CHECK (company_id IS NOT NULL OR prospect_id IS NOT NULL),
  CONSTRAINT growth_tasks_attempts_check CHECK (attempts >= 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_growth_tasks_business_key ON growth_tasks (business_key);
CREATE INDEX IF NOT EXISTS idx_growth_tasks_status_due ON growth_tasks (status, due_at);
CREATE INDEX IF NOT EXISTS idx_growth_tasks_owner ON growth_tasks (owner_user_id);
CREATE INDEX IF NOT EXISTS idx_growth_tasks_company ON growth_tasks (company_id);
CREATE INDEX IF NOT EXISTS idx_growth_tasks_prospect ON growth_tasks (prospect_id);

CREATE TABLE IF NOT EXISTS growth_task_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id uuid NOT NULL REFERENCES growth_tasks(id),
  event_type text NOT NULL,
  actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  -- system: the generator or the dispatch gate acted, not a person.
  actor_kind text NOT NULL DEFAULT 'user',
  reason text,
  detail jsonb,
  -- clock_timestamp(): events of one transaction keep their order (now() is frozen per transaction).
  occurred_at timestamp NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT growth_task_events_type_check CHECK (event_type IN
    ('created', 'assigned', 'started', 'completed', 'cancelled', 'auto_closed',
     'dispatch_blocked', 'dispatched', 'retry_scheduled', 'dead')),
  CONSTRAINT growth_task_events_actor_check CHECK (actor_kind IN ('user', 'system'))
);
CREATE INDEX IF NOT EXISTS idx_growth_task_events_task ON growth_task_events (task_id, occurred_at);

-- growth_append_only() is created by 0165 (C1); redefine it here so this file stands alone.
CREATE OR REPLACE FUNCTION growth_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS growth_task_events_append_only ON growth_task_events;
CREATE TRIGGER growth_task_events_append_only BEFORE UPDATE OR DELETE ON growth_task_events
  FOR EACH ROW EXECUTE FUNCTION growth_append_only();
