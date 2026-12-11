-- 0174_journal_template_anchor_day W2-A Idempotent (T-457: stored month-end anchor day on recurring journal templates)
-- Nullable smallint (1-31): the day of month a template is meant to run on. The server sets it from
-- next_run_on on create and whenever a PATCH changes next_run_on or frequency. NULL (every existing
-- row) keeps the T-453 inference from posted month-end entries. No default, no backfill.
ALTER TABLE journal_templates ADD COLUMN IF NOT EXISTS anchor_day smallint;
