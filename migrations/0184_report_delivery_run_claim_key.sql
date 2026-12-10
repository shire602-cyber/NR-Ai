-- 0184_report_delivery_run_claim_key S9 Idempotent (T-1055: one run per send, so a report pack is never emailed twice)
-- Adds the nullable claim_key column and a unique index on (company_id, claim_key). No existing row is read,
-- rewritten or deleted: old rows keep claim_key NULL, and NULLs never collide in a unique index. The new app
-- writes a key on scheduled and retry runs (scheduled:<subscription>:<window start>, retry:<run>:<attempt>).
-- Safe while the previous app version is still running during a release: it inserts runs without the column,
-- so its rows stay NULL. ADD COLUMN of a nullable column without a default is a metadata-only change; the unique
-- index is built over a table where every key is NULL. lock_timeout makes a blocked run fail fast and re-runnable.
SET LOCAL lock_timeout = '5s';

ALTER TABLE "company_report_delivery_runs" ADD COLUMN IF NOT EXISTS "claim_key" text;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_company_report_delivery_runs_claim_key" ON "company_report_delivery_runs" ("company_id", "claim_key");
