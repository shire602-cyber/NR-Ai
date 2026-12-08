-- 0178_payment_gateway_events_needs_review_idx W4-D Idempotent (T-791: partial index for the T-782 needs-review list)
-- listPaymentsNeedingReview joins payment_links and filters payment_gateway_events.outcome = 'needs_review'.
-- Only those few rows are indexed, so the Invoices page load no longer scans the whole table.
CREATE INDEX IF NOT EXISTS "payment_gateway_events_needs_review_idx"
  ON "payment_gateway_events" ("payment_link_id")
  WHERE "outcome" = 'needs_review';
