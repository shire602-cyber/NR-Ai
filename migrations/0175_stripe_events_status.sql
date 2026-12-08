-- 0175_stripe_events_status W3-C Idempotent (T-653: lease for Stripe webhook event claims)
-- stripe_events.status is 'processing' while a delivery holds the event and 'processed' once the
-- handler succeeded. processed_at doubles as the lease token (set at claim, compared exactly on
-- takeover). Existing rows are completed events, so the default is 'processed'.
-- Additive with a constant default: no rewrite.

ALTER TABLE stripe_events ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'processed';
