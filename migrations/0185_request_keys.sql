-- 0185_request_keys S9 Idempotent (T-1099: a repeated save with one request key posts once)
-- Adds request_keys: one row per (company, user, key) written in the same transaction as the posting it
-- guards. Holds only a hash of the request (operation, target record, body) and the ids of what was
-- created, never request content. Rows cascade with the company or the user and expire after 72 hours
-- (pruned in small batches on write). A new table: no existing row is read, rewritten or deleted, and the
-- previous app version, which never touches it, keeps running during a release.
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "request_keys" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "key" text NOT NULL,
  "operation" text NOT NULL,
  "request_hash" text NOT NULL,
  "result" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "created_at" timestamp NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_request_keys_company_user_key" ON "request_keys" ("company_id", "user_id", "key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_request_keys_created_at" ON "request_keys" ("created_at");
