-- 0164_c4_growth_founder_dashboard C4 Idempotent
-- Founder growth dashboard inputs: immutable plan versions + targets + capacity, entity channel
-- attribution, and append-only month-end snapshots. No prices or AED amounts.

CREATE TABLE IF NOT EXISTS growth_plan_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  label text NOT NULL,
  version integer NOT NULL,
  note text,
  created_by uuid,
  created_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT growth_plan_versions_label_check CHECK (label IN ('original_budget', 'revised_forecast'))
);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_growth_plan_versions_label_version
  ON growth_plan_versions (label, version);

CREATE TABLE IF NOT EXISTS growth_plan_targets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_version_id uuid NOT NULL REFERENCES growth_plan_versions(id),
  plan_label text NOT NULL,
  month text NOT NULL,
  channel text NOT NULL,
  gross_target integer NOT NULL DEFAULT 0,
  loss_budget integer NOT NULL DEFAULT 0,
  created_by uuid,
  created_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT growth_plan_targets_channel_check CHECK (channel IN ('partner', 'abc_nr', 'direct', 'inbound', 'all')),
  CONSTRAINT growth_plan_targets_month_check CHECK (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  CONSTRAINT growth_plan_targets_nonneg_check CHECK (gross_target >= 0 AND loss_budget >= 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_growth_plan_targets_cell
  ON growth_plan_targets (plan_version_id, month, channel);
CREATE INDEX IF NOT EXISTS idx_growth_plan_targets_month ON growth_plan_targets (plan_label, month);

CREATE TABLE IF NOT EXISTS growth_plan_capacity (
  plan_version_id uuid NOT NULL REFERENCES growth_plan_versions(id),
  month text NOT NULL,
  available_staff_hours integer,
  created_by uuid,
  created_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT growth_plan_capacity_nonneg_check CHECK (available_staff_hours IS NULL OR available_staff_hours >= 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_growth_plan_capacity_cell
  ON growth_plan_capacity (plan_version_id, month);

CREATE TABLE IF NOT EXISTS growth_entity_channels (
  company_id uuid PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  channel text NOT NULL,
  source_ref text,
  set_by uuid REFERENCES users(id) ON DELETE SET NULL,
  set_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT growth_entity_channels_channel_check CHECK (channel IN ('partner', 'abc_nr', 'direct', 'inbound'))
);

CREATE TABLE IF NOT EXISTS growth_month_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  month text NOT NULL,
  revision integer NOT NULL,
  payload jsonb NOT NULL,
  created_by uuid,
  created_at timestamp NOT NULL DEFAULT now(),
  reason text
);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_growth_month_snapshots_month_revision
  ON growth_month_snapshots (month, revision);

CREATE OR REPLACE FUNCTION growth_c4_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only (plan versions and snapshots are never rewritten)', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS growth_plan_versions_immutable ON growth_plan_versions;
CREATE TRIGGER growth_plan_versions_immutable BEFORE UPDATE OR DELETE ON growth_plan_versions
  FOR EACH ROW EXECUTE FUNCTION growth_c4_immutable();
DROP TRIGGER IF EXISTS growth_plan_targets_immutable ON growth_plan_targets;
CREATE TRIGGER growth_plan_targets_immutable BEFORE UPDATE OR DELETE ON growth_plan_targets
  FOR EACH ROW EXECUTE FUNCTION growth_c4_immutable();
DROP TRIGGER IF EXISTS growth_plan_capacity_immutable ON growth_plan_capacity;
CREATE TRIGGER growth_plan_capacity_immutable BEFORE UPDATE OR DELETE ON growth_plan_capacity
  FOR EACH ROW EXECUTE FUNCTION growth_c4_immutable();
DROP TRIGGER IF EXISTS growth_month_snapshots_immutable ON growth_month_snapshots;
CREATE TRIGGER growth_month_snapshots_immutable BEFORE UPDATE OR DELETE ON growth_month_snapshots
  FOR EACH ROW EXECUTE FUNCTION growth_c4_immutable();
