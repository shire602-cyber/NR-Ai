-- 0160_c2_growth_classification_and_lifecycle C2 Idempotent
-- Company growth classification (production default when absent), activation lifecycle status and
-- amount/reason evidence columns for refunds, losses, reactivations and corrections.

CREATE TABLE IF NOT EXISTS growth_company_classifications (
  company_id uuid PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  classification text NOT NULL,
  previous_classification text,
  reason text,
  set_by uuid REFERENCES users(id) ON DELETE SET NULL,
  set_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT growth_company_classifications_value_check
    CHECK (classification IN ('production', 'staff_demo', 'sandbox', 'internal_test'))
);
CREATE INDEX IF NOT EXISTS idx_growth_company_classifications_class
  ON growth_company_classifications (classification);

ALTER TABLE growth_entity_events ADD COLUMN IF NOT EXISTS amount_fils bigint;
ALTER TABLE growth_entity_events ADD COLUMN IF NOT EXISTS reason text;

ALTER TABLE growth_entity_activations ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active';
ALTER TABLE growth_entity_activations ADD COLUMN IF NOT EXISTS status_changed_at timestamp;
ALTER TABLE growth_entity_activations ADD COLUMN IF NOT EXISTS status_reason text;
