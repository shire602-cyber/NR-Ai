-- 0161_receipts_review_issues (receipt review queue). Idempotent: adds the nullable jsonb column that records why intake/autopilot held a receipt (code, severity, message).
ALTER TABLE receipts ADD COLUMN IF NOT EXISTS review_issues jsonb;
