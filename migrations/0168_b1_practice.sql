-- 0168_b1_practice B1 Idempotent
-- Accounting-practice package: a person may work for several practices, client access gets scope,
-- active dates and an invitation expiry, staff assignments name both practice and client, the
-- client owner approves individual staff, and Practice is sold through a persisted quote request
-- and a separate commercial engagement that grants no access to financial records.
-- Re-sequenced to the next free number before it is pushed.

-- 1. Several practices per person. Membership stays unique per (firm, user).
DROP INDEX IF EXISTS "uniq_firm_members_user";
CREATE UNIQUE INDEX IF NOT EXISTS "uniq_firm_members_firm_user" ON "firm_members" ("firm_id", "user_id");
CREATE INDEX IF NOT EXISTS "idx_firm_members_user" ON "firm_members" ("user_id");

-- 2. Scoped, dated, expiring client links.
ALTER TABLE "firm_client_links" ADD COLUMN IF NOT EXISTS "access_level" text NOT NULL DEFAULT 'full';
ALTER TABLE "firm_client_links" ADD COLUMN IF NOT EXISTS "staff_approval" text NOT NULL DEFAULT 'firm_managed';
ALTER TABLE "firm_client_links" ADD COLUMN IF NOT EXISTS "starts_at" timestamp;
ALTER TABLE "firm_client_links" ADD COLUMN IF NOT EXISTS "ends_at" timestamp;
ALTER TABLE "firm_client_links" ADD COLUMN IF NOT EXISTS "invite_expires_at" timestamp;
-- Pending invitations that predate expiry get a fresh 14 day window instead of silently dying.
UPDATE "firm_client_links" SET "invite_expires_at" = now() + interval '14 days'
  WHERE "status" = 'invited' AND "invite_expires_at" IS NULL;
DO $$ BEGIN
  ALTER TABLE "firm_client_links" ADD CONSTRAINT "firm_client_links_access_level_check"
    CHECK ("access_level" IN ('view', 'bookkeeping', 'full'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "firm_client_links" ADD CONSTRAINT "firm_client_links_staff_approval_check"
    CHECK ("staff_approval" IN ('firm_managed', 'owner_approval'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "firm_client_links" ADD CONSTRAINT "firm_client_links_dates_check"
    CHECK ("ends_at" IS NULL OR "starts_at" IS NULL OR "ends_at" > "starts_at");
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- One active practice per customer (a transfer revokes the old link in the same transaction).
-- Fails loudly (with the count) when existing data already has two active links for one
-- company: resolve those rows first, the release must not ship without the constraint.
DO $$
DECLARE dupes integer;
BEGIN
  SELECT count(*) INTO dupes FROM (
    SELECT "company_id" FROM "firm_client_links"
     WHERE "status" = 'active' AND "company_id" IS NOT NULL
     GROUP BY "company_id" HAVING count(*) > 1) d;
  IF dupes > 0 THEN
    RAISE EXCEPTION 'uniq_firm_client_links_one_active: % companies have more than one active firm link', dupes;
  END IF;
  CREATE UNIQUE INDEX IF NOT EXISTS "uniq_firm_client_links_one_active"
    ON "firm_client_links" ("company_id") WHERE "status" = 'active' AND "company_id" IS NOT NULL;
END $$;

CREATE INDEX IF NOT EXISTS "idx_firm_company_grants_user_company" ON "firm_company_grants" ("user_id", "company_id");

-- 3. Staff assignments name the practice as well as the client.
ALTER TABLE "firm_staff_assignments" ADD COLUMN IF NOT EXISTS "firm_id" uuid REFERENCES "firms"("id") ON DELETE CASCADE;
UPDATE "firm_staff_assignments" fsa SET "firm_id" = g."firm_id"
  FROM "firm_company_grants" g
  WHERE fsa."firm_id" IS NULL AND g."user_id" = fsa."user_id" AND g."company_id" = fsa."company_id";
UPDATE "firm_staff_assignments" fsa SET "firm_id" = m."firm_id"
  FROM "firm_members" m
  WHERE fsa."firm_id" IS NULL AND m."user_id" = fsa."user_id"
    AND (SELECT count(*) FROM "firm_members" m2 WHERE m2."user_id" = fsa."user_id") = 1;
UPDATE "firm_staff_assignments" fsa SET "firm_id" = '00000000-0000-4000-8000-000000000001'
  FROM "users" u
  WHERE fsa."firm_id" IS NULL AND u."id" = fsa."user_id" AND u."firm_role" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_firm_staff_assignments_firm" ON "firm_staff_assignments" ("firm_id", "company_id");

-- An external practice may only assign its own staff to a client it has an active link with.
CREATE OR REPLACE FUNCTION firm_staff_assignment_scope_guard() RETURNS trigger AS $$
DECLARE
  is_nr boolean;
BEGIN
  IF NEW.firm_id IS NULL THEN RETURN NEW; END IF;
  SELECT f.is_nr INTO is_nr FROM firms f WHERE f.id = NEW.firm_id;
  IF is_nr IS NULL THEN
    RAISE EXCEPTION 'firm_staff_assignments: unknown firm %', NEW.firm_id USING ERRCODE = '23503';
  END IF;
  IF is_nr THEN RETURN NEW; END IF;
  IF NOT EXISTS (SELECT 1 FROM firm_members m WHERE m.firm_id = NEW.firm_id AND m.user_id = NEW.user_id) THEN
    RAISE EXCEPTION 'firm_staff_assignments: user is not on the roster of firm %', NEW.firm_id
      USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM firm_client_links l WHERE l.firm_id = NEW.firm_id
                 AND l.company_id = NEW.company_id AND l.status = 'active') THEN
    RAISE EXCEPTION 'firm_staff_assignments: firm % has no active link with the client', NEW.firm_id
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS firm_staff_assignment_scope_guard ON "firm_staff_assignments";
CREATE TRIGGER firm_staff_assignment_scope_guard
  BEFORE INSERT OR UPDATE OF firm_id, user_id, company_id ON "firm_staff_assignments"
  FOR EACH ROW EXECUTE FUNCTION firm_staff_assignment_scope_guard();

-- 4. Client-owner approval of individual staff (external practices).
CREATE TABLE IF NOT EXISTS "firm_staff_access_requests" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "firm_id" uuid NOT NULL REFERENCES "firms"("id") ON DELETE CASCADE,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "link_id" uuid NOT NULL REFERENCES "firm_client_links"("id") ON DELETE CASCADE,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "role" text NOT NULL DEFAULT 'accountant',
  "status" text NOT NULL DEFAULT 'requested',
  "requested_by" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "requested_at" timestamp NOT NULL DEFAULT now(),
  "decided_by" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "decided_at" timestamp,
  "decision_note" text,
  CONSTRAINT "firm_staff_access_requests_status_check"
    CHECK ("status" IN ('requested', 'approved', 'rejected', 'cancelled'))
);
CREATE UNIQUE INDEX IF NOT EXISTS "uniq_firm_staff_access_requests_open"
  ON "firm_staff_access_requests" ("firm_id", "company_id", "user_id") WHERE "status" = 'requested';
CREATE INDEX IF NOT EXISTS "idx_firm_staff_access_requests_company"
  ON "firm_staff_access_requests" ("company_id", "status");

-- 5. Invitation of an existing person to a practice roster (they accept with their own account).
CREATE TABLE IF NOT EXISTS "firm_member_invitations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "firm_id" uuid NOT NULL REFERENCES "firms"("id") ON DELETE CASCADE,
  "invitee_email" text NOT NULL,
  "role" text NOT NULL,
  "status" text NOT NULL DEFAULT 'invited',
  "invited_by" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "invited_at" timestamp NOT NULL DEFAULT now(),
  "expires_at" timestamp NOT NULL,
  "accepted_by" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "accepted_at" timestamp,
  "revoked_by" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "revoked_at" timestamp,
  CONSTRAINT "firm_member_invitations_status_check"
    CHECK ("status" IN ('invited', 'accepted', 'declined', 'revoked'))
);
CREATE UNIQUE INDEX IF NOT EXISTS "uniq_firm_member_invitations_open"
  ON "firm_member_invitations" ("firm_id", lower("invitee_email")) WHERE "status" = 'invited';

-- 6. Practice quote requests (assisted sale; no published price) and the commercial engagement.
CREATE TABLE IF NOT EXISTS "practice_quote_requests" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "reference" text NOT NULL,
  "request_key" text NOT NULL,
  "prospect_id" uuid REFERENCES "growth_prospects"("id"),
  "locale" text NOT NULL DEFAULT 'en',
  "firm_name" text NOT NULL,
  "contact_name" text NOT NULL,
  "contact_email" text NOT NULL,
  "contact_phone" text,
  "files_estimate" integer,
  "seats_estimate" integer,
  "payer" text NOT NULL DEFAULT 'practice',
  "covered_entities" integer,
  "migration_scope" text,
  "document_allowance" integer,
  "support_level" text,
  "renewal_term" text,
  "notes" text,
  "status" text NOT NULL DEFAULT 'requested',
  "sales_owner_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "sales_assigned_at" timestamp,
  "confirmation_outbox_id" uuid,
  "quoted_terms" jsonb,
  "quoted_by" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "quoted_at" timestamp,
  "decided_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now(),
  CONSTRAINT "practice_quote_requests_status_check"
    CHECK ("status" IN ('requested', 'quoted', 'accepted', 'declined', 'expired')),
  CONSTRAINT "practice_quote_requests_locale_check" CHECK ("locale" IN ('en', 'ar')),
  CONSTRAINT "practice_quote_requests_payer_check" CHECK ("payer" IN ('practice', 'client', 'split'))
);
CREATE UNIQUE INDEX IF NOT EXISTS "uniq_practice_quote_requests_reference" ON "practice_quote_requests" ("reference");
CREATE UNIQUE INDEX IF NOT EXISTS "uniq_practice_quote_requests_key" ON "practice_quote_requests" ("request_key");
CREATE INDEX IF NOT EXISTS "idx_practice_quote_requests_owner" ON "practice_quote_requests" ("sales_owner_user_id", "status");

CREATE TABLE IF NOT EXISTS "practice_commercial_engagements" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "quote_id" uuid NOT NULL REFERENCES "practice_quote_requests"("id"),
  "firm_id" uuid REFERENCES "firms"("id") ON DELETE SET NULL,
  "status" text NOT NULL DEFAULT 'active',
  "terms" jsonb NOT NULL,
  "accepted_by_name" text NOT NULL,
  "accepted_by_email" text NOT NULL,
  "accepted_via" text NOT NULL,
  "recorded_by" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "accepted_at" timestamp NOT NULL DEFAULT now(),
  "starts_on" text,
  "renews_on" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  CONSTRAINT "practice_commercial_engagements_status_check"
    CHECK ("status" IN ('active', 'suspended', 'ended'))
);
CREATE UNIQUE INDEX IF NOT EXISTS "uniq_practice_commercial_engagements_quote" ON "practice_commercial_engagements" ("quote_id");
