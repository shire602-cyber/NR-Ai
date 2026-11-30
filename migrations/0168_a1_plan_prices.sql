-- 0168_a1_plan_prices A1 Idempotent
-- Admin-controlled plan prices (owner decision, reverses the STEP3 "prices only in shared/plans.ts"
-- rule). Append-only: a price change is a new row; the current price of a plan and cycle is the
-- latest row with effective_from <= now(). With no row, the defaults in shared/plan-price-defaults.ts
-- apply. NR platform data, not tenant data (no company_id). Amounts are integer fils (AED).
-- Renumbering note: this file is renumbered before it is pushed (A2 takes 0169).

CREATE TABLE IF NOT EXISTS plan_prices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_id text NOT NULL,
  billing_cycle text NOT NULL,
  amount_fils bigint NOT NULL,
  currency text NOT NULL DEFAULT 'AED',
  stripe_price_id text,
  stripe_verified boolean NOT NULL DEFAULT false,
  effective_from timestamp NOT NULL DEFAULT now(),
  created_by uuid,
  created_by_email text,
  reason text NOT NULL,
  created_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT plan_prices_plan_check CHECK (plan_id IN
    ('starter', 'professional', 'enterprise', 'managed', 'einvoice')),
  CONSTRAINT plan_prices_cycle_check CHECK (billing_cycle IN ('monthly', 'yearly')),
  CONSTRAINT plan_prices_cycle_for_plan_check CHECK (
    (plan_id IN ('starter', 'professional', 'enterprise'))
    OR (plan_id = 'managed' AND billing_cycle = 'monthly')
    OR (plan_id = 'einvoice' AND billing_cycle = 'yearly')),
  CONSTRAINT plan_prices_amount_check CHECK (amount_fils > 0),
  CONSTRAINT plan_prices_currency_check CHECK (currency = 'AED'),
  CONSTRAINT plan_prices_reason_check CHECK (length(btrim(reason)) > 0)
);
CREATE INDEX IF NOT EXISTS idx_plan_prices_current
  ON plan_prices (plan_id, billing_cycle, effective_from DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_plan_prices_stripe_price
  ON plan_prices (stripe_price_id) WHERE stripe_price_id IS NOT NULL;

CREATE OR REPLACE FUNCTION plan_prices_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'plan_prices is append-only: record a new price row instead'
    USING ERRCODE = 'integrity_constraint_violation';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS plan_prices_append_only_guard ON plan_prices;
CREATE TRIGGER plan_prices_append_only_guard BEFORE UPDATE OR DELETE ON plan_prices
  FOR EACH ROW EXECUTE FUNCTION plan_prices_append_only();
-- TRUNCATE does not fire row-level triggers, so it needs its own statement-level guard.
DROP TRIGGER IF EXISTS plan_prices_no_truncate_guard ON plan_prices;
CREATE TRIGGER plan_prices_no_truncate_guard BEFORE TRUNCATE ON plan_prices
  FOR EACH STATEMENT EXECUTE FUNCTION plan_prices_append_only();
