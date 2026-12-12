# Deploy runbook: integration branch `claude/eloquent-maxwell-kjxxjc` to `main` (migrations 0089 through 0185)

Hosting on your own server instead of Railway: see [SELF-HOSTING.md](SELF-HOSTING.md).

A Vercel and UAE PostgreSQL option is described in the [Vercel and UAE PostgreSQL runbook](vercel-uae-production-config.md). It is a plan, not the confirmed production setup: the live host and database region are not confirmed, and no public page may name a provider or region.

Owner-run. The former branch `claude/eloquent-maxwell-kjxxjc` is now the integration branch: features merge into it,
release PRs merge it into `main`, and `main` deploys. It reached `main` once already (#67, #285). The migration journal
head on the integration branch is 0185 (`0185_einvoice_tax_group_memberships`, 185 journal entries in total; number 0163 is unused).
The first production deploy applies 97 journal entries (0089 through 0185) that rewrite some production data
(users, roles, FX rates, bank GL links and reconciliation rules, portal tokens, audit chain, subscriptions). Production
deploy is still gated on sections 1 to 3 being complete and signed off. Doc-derived or external items
(A-Cube, email, Stripe, WPS, GPSSA, FAF) are listed in section 9 and stay off until proven.

## Launch go/no-go

Tick every item before the first production launch. Any unticked item is a no-go. Owner means the repository
owner; Platform means whoever runs the Railway project. Sections 1 to 9 below hold the detail.

Ready to verify (Platform unless stated):

- [ ] Verified backup taken and restored to a scratch database: [section 1](#1-pre-deploy-verified-backup), [BACKUP_RESTORE_DRILL.md](../BACKUP_RESTORE_DRILL.md).
- [ ] Migration rehearsal (0089 through 0185) passed on a restored snapshot and the findings are signed off by the Owner: [section 2](#2-migration-rehearsal-on-a-restored-production-snapshot), [MIGRATION-REHEARSAL.md](MIGRATION-REHEARSAL.md).
- [ ] Production env set: [section 3](#3-environment-to-set-on-railway-before-the-deploy) (`TRUST_PROXY_HOPS`, `RBAC_ENFORCE=enforce`, `AUTO_MIGRATE_ON_BOOT=false`, `TOKEN_ENCRYPTION_KEY`, Redis, `FRONTEND_URL`, durable storage with `STORAGE_STRICT=true`). With PR #324 a missing `FRONTEND_URL`, or no Redis (`REDIS_URL`, or `UPSTASH_REDIS_REST_URL` plus `UPSTASH_REDIS_REST_TOKEN`), stops production boot (`server/config/env.ts`, `validateEnv`); a missing `AUTH_PUBLIC_URL` only logs a warning, but set it too.
- [ ] Production boot checks added by #1397 pass, or the new build will not start (`server/config/env.ts`, `validateEnv`). Check in Railway's production variables, by name only, never by copying a value into a ticket or chat:
  - `SESSION_SECRET`, `JWT_SECRET` and `TOKEN_ENCRYPTION_KEY` are three different values, none is the `.env.example` placeholder, each has at least 10 different characters, none repeats a short pattern, and none contains `changeme`, `password`, `secret`, `example`, `placeholder`, `default`, `test1234` or `qwerty`. Replace any that fail with `openssl rand -base64 48`. Changing `SESSION_SECRET` signs everyone out, and changing `TOKEN_ENCRYPTION_KEY` needs the rotation steps in section 3.
  - `TURNSTILE_SECRET_KEY` and `TURNSTILE_SITE_KEY` are both set (section "Production registration (R4-04)").
  - If `STRIPE_SECRET_KEY` is set, `STRIPE_WEBHOOK_SECRET` is set too.
  - Every platform admin has enrolled an authenticator (R4-01, section 3), or admin pages answer 403 after the deploy.
  - If the release PR's Railway preview deployment fails, read its deploy log first: a line "Production environment validation failed" lists the variable names to fix.
- [ ] Feature variables for unproven items (`EINVOICE_PROVIDER`, `ACUBE_*`, Stripe, email) are unset: section 9.
- [ ] Release phase runs `node dist/migrate.js`: check Settings > Deploy against `deploy/railway-service-settings.json`.
- [ ] Liveness and readiness answer: `curl -s https://<host>/health/live`, `curl -s https://<host>/health/ready` and `curl -s https://<host>/health`.
- [ ] Railway healthcheck path set to `/health/ready` (there is no `railway.json`, so check Settings > Deploy in the dashboard); with it, a failed boot leaves the previous deployment serving.
- [ ] `/api/version` commit equals the merged SHA: `curl -s https://<host>/api/version`.
- [ ] Post-deploy smoke passes and the site loads in a browser: [section 5](#5-post-deploy-checks).
- [ ] Rollback understood, with the backup kept until sign-off: [section 7](#7-rollback).
- [ ] External uptime check on `/health/live` and `/api/version` with alerts: [SELF-HOSTING.md section 7](SELF-HOSTING.md#7-monitoring-and-logs) (the check applies to Railway too).

Open owner items (no-go until done; each is outside the code):

- [ ] Owner: branch protection on `main` with the required CI checks. Verify: repository Settings > Branches shows the rule.
- [ ] Owner: operator error alerts on. Set `OPS_ALERT_EMAIL` (comma-separated addresses) with an email provider (`RESEND_API_KEY` or SMTP). App errors (5xx, unhandled, failed jobs, dead emails) then email those addresses through the outbox, one per error and route per 15 minutes, 20 per hour at most. There is no third-party error processor (`SENTRY_DSN` is ignored). Verify: as a platform admin, `POST /api/admin/monitoring/test-event` (3 per hour) answers 202 with an `outboxId` and the mail arrives; 409 `ALERT_PATH_INACTIVE` means `OPS_ALERT_EMAIL` or the provider is missing; `/health` (admin) shows `errorTracking: "email"`. Recovery notices come from the uptime watchdog closing its issue ([UPTIME-WATCHDOG.md](UPTIME-WATCHDOG.md)) or the external uptime monitor.
- [ ] Owner and Platform: staging redeployed to current `main` with smoke credentials. Verify: staging `/api/version` equals the `main` SHA and `npm run smoke:prod:routes` passes ([section 5](#5-post-deploy-checks); last record: [STAGING-VERIFY-2026-11-26.md](STAGING-VERIFY-2026-11-26.md)).
- [ ] Owner: ASP sandbox credentials received and a first live dry run done. Verify: the sandbox run log in [asp-sandbox-runbook.md](asp-sandbox-runbook.md) has an entry per ASP.
- [ ] Owner: the Peppol scheme for buyers without a TRN confirmed with each ASP ([asp-sandbox-runbook.md](asp-sandbox-runbook.md), checklist item "Buyer without a TRN").
- [ ] Owner: the live OCR and AI provider key set (`OPENAI_API_KEY`, see `.env.example`). Verify: an AI/OCR request succeeds on staging with the live key.

Release state and remaining defects: [RELEASE-REGISTER-2026-11-25.md](RELEASE-REGISTER-2026-11-25.md).

## 1. Pre-deploy: verified backup

1. Confirm Railway Postgres snapshots are enabled; note the retention window. A snapshot
   restore is in place (it overwrites the live volume), so it is not an isolated test:
   verify restorability with the dump below, restored into a separate scratch database
   (`scripts/ops/railway-restore-drill.sh`, see the "Railway restore drill" section of
   [docs/BACKUP_RESTORE_DRILL.md](../BACKUP_RESTORE_DRILL.md)). `scripts/ops/restore-drill.sh`
   is for the self-hosted stack only.
2. Immediately before deploy take a manual dump and verify it restores (see
   [docs/BACKUP_RESTORE_DRILL.md](../BACKUP_RESTORE_DRILL.md)):
   ```
   archive="prod-pre-0089-$(date +%Y%m%d-%H%M).dump"
   pg_dump "$DATABASE_URL" -Fc -f "$archive" &&
     pg_restore --list "$archive" > archive.list
   ```
   Verify the restore on the disposable cluster using section 2e.
   **Client version.** `pg_dump` refuses a server newer than itself. The nightly backup
   (`.github/workflows/nightly-db-backup.yml`), the rehearsal (`backup-rehearsal.yml`) and
   `scripts/ops/railway-backup.sh` take the client major from one setting: the repository variable
   `PG_CLIENT_MAJOR` (Settings, Secrets and variables, Actions, Variables), default `16` when unset; the
   script reads the environment variable of the same name. Before each dump a pre-flight compares
   `pg_dump --version` with `SHOW server_version_num` and fails naming `PG_CLIENT_MAJOR` if the server is
   newer. When Railway Postgres is upgraded to a new major, set the variable to that major first, then run
   the rehearsal workflow. Never put connection strings in the variable or in logs.
3. Record the dump name, size, checksum and the production row counts for `companies`, `users`,
   `company_users`, `journal_entries`, `invoices`. Keep the dump until the post-deploy smoke passes
   and the findings review (section 3) is signed off. Never commit dumps.

## 2. Migration rehearsal on a restored production snapshot

Run the driver in section 2e with the custom-format archive from section 1. It restores the
archive into a fresh database on the verified disposable cluster. Keep the per-file timings,
release log and boot results with the rehearsal record.

Use a direct PostgreSQL connection for the release runner. The release schema guard verifies the
definition and validity of the VAT-group audit membership index. It uses a dedicated session with
at least five minutes for each statement and an advisory lock to serialize retries. A failed build
exits the release command with a nonzero status.

### 2a. Capture BEFORE migrating (pre-state counts)

Run these checks on the restored snapshot before the release migration.

```sql
-- 0092: placeholder users that become pending invitations / are deleted
SELECT count(*) AS placeholder_users FROM users WHERE password_hash = '';
SELECT count(*) AS placeholder_memberships FROM company_users cu
  JOIN users u ON u.id = cu.user_id WHERE u.password_hash = '';
-- 0092: company_users roles that will be rewritten, and how many map to employee
SELECT role, count(*) FROM company_users
 WHERE role NOT IN ('owner','admin','accountant','bookkeeper','approver','employee','viewer')
 GROUP BY role ORDER BY 2 DESC;
SELECT count(*) AS roles_mapping_to_employee FROM company_users
 WHERE role NOT IN ('owner','admin','accountant','bookkeeper','approver','employee','viewer')
   AND lower(trim(role)) NOT IN ('owner','admin','accountant','bookkeeper','approver','employee','viewer',
                                 'cfo','manager','readonly','read_only','read-only');
-- 0092: accounts that differ only by email case
SELECT count(*) FROM (SELECT lower(trim(email)) FROM users GROUP BY 1 HAVING count(*) > 1) d;
-- 0094: non-FTA FX rows and how many companies exist (one company = assigned, else legacy_unscoped)
SELECT (SELECT count(*) FROM companies) AS companies,
       count(*) FILTER (WHERE source <> 'fta') AS non_fta_rates,
       count(*) FILTER (WHERE source = 'manual') AS manual_rates
  FROM exchange_rates;
-- 0097: reconciliation rules that will be switched off. account_id does not exist before 0097, so
-- on a main schema every active rule counts as "without account" and is deactivated.
SELECT count(*) FILTER (WHERE match_type NOT IN ('exact','contains','starts_with','regex','equals','equal','is')) AS bad_match_type,
       count(*) FILTER (WHERE is_active) AS active_rules_all_deactivated_by_0097
  FROM reconciliation_rules;
-- 0103: plaintext portal tokens that will be hashed (links then expire within 90 days)
SELECT count(*) FROM customer_contacts WHERE portal_access_token IS NOT NULL;
-- 0113: record both totals for the post-migration comparison
SELECT count(*) AS free_rows_before FROM subscriptions WHERE plan_id = 'free';
SELECT count(*) AS companies_without_subscription_before FROM companies c
 WHERE NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s.company_id = c.id);
-- 0109: audit rows that will be chained as legacy
SELECT count(*) FROM audit_logs;
```

### 2b. Capture AFTER migrating (post-state counts and findings)

```sql
-- 0090 and 0092 findings: read every row; the owner signs off the list
SELECT kind, count(*) FROM ledger_repair_findings GROUP BY kind ORDER BY 2 DESC;
SELECT kind, count(*) FROM identity_migration_findings GROUP BY kind ORDER BY 2 DESC;
SELECT * FROM ledger_repair_findings ORDER BY found_at LIMIT 200;
SELECT * FROM identity_migration_findings ORDER BY created_at;
-- 0092: invitations created from placeholders (users to re-invite)
SELECT count(*) FROM company_invitations WHERE status = 'pending';
-- 0094: rates ignored by lookups, and inverted rows rewritten
SELECT count(*) FILTER (WHERE legacy_unscoped) AS legacy_unscoped,
       count(*) FILTER (WHERE legacy_inverted) AS legacy_inverted FROM exchange_rates;
-- 0097: deactivated rules (tenants must review)
SELECT count(*) FROM reconciliation_rules WHERE NOT is_active;
-- 0103: hashed portal tokens, and contacts the contact_id backfill could not resolve
SELECT count(*) FROM portal_access_tokens WHERE kind = 'link';
SELECT count(*) FROM portal_contact_backfill_findings;
-- 0108: NR firm seeded and existing data backfilled
SELECT (SELECT count(*) FROM firms) AS firms, (SELECT count(*) FROM firm_members) AS firm_members,
       (SELECT count(*) FROM firm_client_links) AS client_links,
       (SELECT count(*) FROM firm_company_grants) AS company_grants;
-- 0109: audit chain sealed
SELECT count(*) FILTER (WHERE legacy) AS legacy_chained, count(*) AS total FROM audit_logs;
-- 0113: subtract free_rows_before from free_rows_after
SELECT count(*) AS free_rows_after FROM subscriptions WHERE plan_id = 'free';
SELECT count(*) AS companies_without_subscription_after FROM companies c
 WHERE NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s.company_id = c.id);
```

The increase in Free rows must equal `companies_without_subscription_before`.
The post-migration `companies_without_subscription_after` count must be zero.

### 2c. Read-only scripts (`scripts/qa/`, READ ONLY transactions, safe on the snapshot or production)

```
DATABASE_URL=... node scripts/qa/find-bad-closing-entries.mjs --json    > findings-closing.json
DATABASE_URL=... node scripts/qa/find-inverted-rates.mjs                > findings-rates.txt
DATABASE_URL=... node scripts/qa/find-sales-ledger-drift.mjs            > findings-sales.txt
DATABASE_URL=... node scripts/qa/find-purchases-ledger-drift.mjs        > findings-purchases.txt
DATABASE_URL=... npx tsx scripts/qa/repair-misposted-payments.ts --json > findings-payment-accounts.json
```

`repair-misposted-payments.ts` (X5) lists bill and invoice payments posted to a header account or
to the generic `1020 Bank Accounts` while the company has its own bank account GL (those bank lines
could never be matched). It is read-only unless `--apply --company <uuid>` is passed; the repair
reverses each unmatched payment through `bills.reversePayment` / `invoices.reversePayment` and
records it again (same date, amount, rate, reference) on the primary bank account GL. Payments
already matched to a bank line, or dated in a locked period, are skipped and reported. Run the
repair only after the owner has reviewed the findings, with a fresh backup.

Pre-deploy SQL check (read-only): parent/child posting accounts. `accounts.parent_id` is created by
0093, so on a pre-0089 (main) schema this script errors; run it on the MIGRATED rehearsal copy before
the deploy (rehearsal: [MIGRATION-REHEARSAL.md](MIGRATION-REHEARSAL.md), finding 4). Any parent (header) account that already carries posted journal lines needs an
owner decision before a build that refuses posting to parent accounts goes live:

```
psql "$DATABASE_URL" -f scripts/qa/find-header-posting-accounts.sql
```

Zero rows means clear. Attach the output (even when empty) to the rehearsal record.

Pre-deploy SQL check for the STEP2 removal of Saudi ZATCA and the 15% KSA VAT rate (migration 0133;
read-only, run on production or the snapshot BEFORE the deploy):

```
psql "$DATABASE_URL" -f scripts/qa/find-ksa-zatca-data.sql
```

All counts 0 means clear. Stop rule: a non-zero `zatca_egs_units` / `zatca_documents` count blocks
migration 0133 (it refuses to drop a table that holds rows; export it and get owner sign-off first).
A non-zero count of POSTED 15% documents needs an owner decision before the deploy: their stored
totals and the ledger stay as posted, but re-rendering a stored 15% line (PDF, e-invoice) would
recompute it at 5%. Draft 15% documents, 15% company defaults (reset to 5% by 0133) and
Saudi-address companies are informational.

Pre-deploy SQL check for the STEP3 removal of the unused admin price editor (migration 0134;
read-only, run on production or the snapshot BEFORE the deploy):

```
psql "$DATABASE_URL" -f scripts/qa/find-price-editor-data.sql
```

Both counts 0 means clear. Stop rule: a non-zero `subscription_plans` / `user_subscriptions` count
blocks migration 0134 (it refuses to drop a table that holds rows). Export it
(`\copy subscription_plans TO 'subscription_plans.csv' CSV HEADER`), get owner sign-off, `TRUNCATE`,
then deploy. Those rows never affected any price: plan prices live only in `shared/plans.ts`.

### 2d. Post-migrate checks

After migrating, confirm migration 0133 removed both Saudi ZATCA tables (expect zero rows):

```sql
SELECT table_name FROM information_schema.tables
 WHERE table_schema = 'public' AND table_name LIKE 'zatca\_%';
```

After migrating, confirm migration 0134 removed both price-editor tables (expect zero rows):

```sql
SELECT table_name FROM information_schema.tables
 WHERE table_schema = 'public' AND table_name IN ('subscription_plans', 'user_subscriptions');
```

#### Customer portal invitations (0136) and settlement indexes (0137)

Migration `0137_combine_portal_invitations_and_settlement_indexes.sql` applies the settlement
indexes and replays the portal invitation migration for databases that previously applied the
settlement-only version of 0136.

Migration `0136_step5_portal_invitations.sql` creates `customer_portal_invitations`, adds
`invitation_id`, `last_seen_at` and `revoked_by` to `customer_portal_accounts`, and DELETES every
`company_users` row of a `client_portal` user (portal customers are never company members; their
access comes only from `customer_portal_accounts`). It is idempotent. Before migrating, list what
will be removed (expect only stray rows from the old staff bind flow):

```sql
SELECT cu.company_id, u.email FROM company_users cu JOIN users u ON u.id = cu.user_id
 WHERE u.user_type = 'client_portal';
```

#### Bank GL links, invoice payment claims, and journal provenance (0138–0141)

Migration `0138` repairs eligible bank GL links, including on databases that already recorded
`0097`. Migration `0139` reports invalid GL references and unsafe invoice payment links, including
on databases that already recorded `0138`. Review the linked journals before resolving shared,
ambiguous, mismatched, or competing payments. Migration `0140` restores the bank-created
journal flag on provable legacy receipt allocations and reports competing claims when an earlier
`0139` is already recorded. Migration `0141` restores the bank-created flag for legacy
invoice-linked journals that point back to the same bank transaction and have no payment.
The posted journals and external payment links are preserved during migration.
[Bank GL findings query](../migration-rehearsal.md#review-bank-gl-findings)

For pre-`0097` manual invoice matches, review the payment, journal, and scoped audit records
together. A legacy match to an already-paid invoice may carry no payment or journal pointer.
The unmatch service checks the current receivable balance before clearing that link. The
migration finding still records the missing pointers for operator review.
[Legacy invoice payment evidence](../migration-rehearsal.md#legacy-invoice-payment-evidence)

#### VAT return uniqueness drift (0160) and growth tables (0161-0166)

These migrations are idempotent. They were added after the rehearsal record in
[MIGRATION-REHEARSAL.md](MIGRATION-REHEARSAL.md) and have not been rehearsed against a production snapshot; a
separate ticket covers that.

- `0160_vat_returns_drop_unique_drift` drops any UNIQUE index or constraint on `public.vat_returns` other than the
  primary key (an out-of-repo one, for example from an old `db:push`, makes every amendment fail with 23505), emits a
  `NOTICE` per drop, and creates `idx_vat_returns_company_period` on `(company_id, period_start)` if missing. No-op on
  a clean database.
- `0161_c2_growth_activation_ledger` creates `growth_entity_events` (append-only, enforced by an update-blocking
  trigger), `growth_baseline_entities` and `growth_entity_activations`, with their unique and lookup indexes. New
  tables only; no existing data is touched.
- `0162_c2_growth_classification_and_lifecycle` creates `growth_company_classifications` (value check on
  `production`, `staff_demo`, `sandbox`, `internal_test`) and adds `amount_fils` and `reason` to
  `growth_entity_events` plus `status`, `status_changed_at` and `status_reason` to `growth_entity_activations`.
  Additive only.
- `0164_c4_growth_founder_dashboard` creates the C4 tables `growth_plan_versions`, `growth_plan_targets`,
  `growth_plan_capacity`, `growth_entity_channels` and `growth_month_snapshots`, with update/delete-blocking
  immutability triggers on the plan and snapshot tables. New tables only.
- `0165_c1_growth_prospect_capture` creates the C1 prospect pipeline tables (`growth_prospects`, contacts, touches,
  append-only stage history, dedupe reviews, append-only `growth_suppressions`, sync cursors and failures) with their
  guard triggers. New tables only.
- `0166_c3_growth_tasks` creates `growth_tasks` and the append-only `growth_task_events`. New tables only.

#### Quantity precision widening (0167)

`0167_widen_bill_line_quantity` widens `bill_line_items.quantity` from `numeric(10,2)` and the purchase order and receipt
quantities (`purchase_order_lines.quantity`, `quantity_received`, `quantity_billed`, and
`purchase_order_receipt_lines.quantity`) from `real` to `numeric(16,4)`. It is idempotent and skips columns already
converted.

Locking: each of `purchase_order_lines`, `purchase_order_receipt_lines` and `bill_line_items` is rewritten under
`ACCESS EXCLUSIVE` with its indexes rebuilt, so run it inside the release window. The migration sets
`lock_timeout = '10s'`, so it fails fast (and can simply be re-run) instead of queueing behind a long transaction or
deadlocking with a bill insert.

Pre-flight, on production before migrating (each count must be 0 for the migration to be value-preserving; run one per
real column: `quantity`, `quantity_received`, `quantity_billed` on `purchase_order_lines`, and `quantity` on
`purchase_order_receipt_lines`):

```sql
SELECT count(*) FROM purchase_order_lines WHERE quantity::text::numeric <> round(quantity::text::numeric, 4);
SELECT count(*) FROM purchase_order_lines WHERE quantity_received::text::numeric <> round(quantity_received::text::numeric, 4);
SELECT count(*) FROM purchase_order_lines WHERE quantity_billed::text::numeric <> round(quantity_billed::text::numeric, 4);
SELECT count(*) FROM purchase_order_receipt_lines WHERE quantity::text::numeric <> round(quantity::text::numeric, 4);
```

If every count is 0 the conversion preserves every value. If any is non-zero, list those rows (`SELECT id, quantity ...`)
for the Owner before migrating: those quantities will be rounded to four decimals.

Abort case: the migration raises `Cannot widen <table>.<column>: id <id>, value <v> rounds to 0.0000` when a positive
quantity would round to zero (for example `0.00001`). Nothing is changed (the whole migration rolls back). Fix the named
row first (correct the quantity to a real amount, or set it to 0 if the line was never received), then re-run.

After migrating, confirm there is no stray unique index on `vat_returns` (expect only the primary key) and that the
growth objects exist (expect the `growth_*` tables from 0161 to 0166 and the `growth_entity_events_append_only` trigger):

```sql
SELECT indexname FROM pg_indexes
 WHERE schemaname = 'public' AND tablename = 'vat_returns' AND indexdef LIKE 'CREATE UNIQUE%';

SELECT table_name FROM information_schema.tables
 WHERE table_schema = 'public' AND table_name LIKE 'growth\_%';

SELECT tgname FROM pg_trigger WHERE tgname = 'growth_entity_events_append_only';
```

#### Migration factory tables (0168)

`0168_b3_migration_factory` creates `migration_batches`, `migration_batch_files`, `migration_batch_rows` and
`migration_mapping_templates` (plus `claimed_at` and `attempt` columns on `migration_batches`) with their indexes. New
tables only, every statement uses `IF NOT EXISTS`, so it is idempotent and safe to re-run; no existing data is rewritten.
Rehearsal status: not yet rehearsed on a restored snapshot (no Postgres available to the builder); the Owner rehearsal in
section 2 must cover it.

#### Practice package tables (0170)

`0170_b1_practice` changes `firm_members` (indexes), `firm_client_links` (5 columns for scope, active dates and
invitation expiry, 3 checks and a partial unique index), `firm_staff_assignments` (practice and client columns plus a
trigger) and creates `firm_staff_access_requests`, `firm_member_invitations`, `practice_quote_requests` and
`practice_commercial_engagements`. Every statement is guarded (`IF NOT EXISTS`, `DROP ... IF EXISTS`), so it is
idempotent and safe to re-run; no existing data is rewritten. The feature is off by default
(`FIRM_EXTERNAL_PRACTICES`), so the migration is inert until the flag is turned on. Rehearsal status: not yet rehearsed
on a restored snapshot; the Owner rehearsal in section 2 must cover it.

#### Plan prices table (0171)

`0171_a1_plan_prices` creates `plan_prices` (admin-editable plan prices, platform data with no `company_id`) with an
index, and the triggers that make it append-only: UPDATE and DELETE are rejected, and so is TRUNCATE (a statement-level
guard), so the price history cannot be rewritten. A price change is a new row; the current price is the latest row whose
`effective_from` has passed. Every statement is guarded (`IF NOT EXISTS`, `CREATE OR REPLACE`, `DROP TRIGGER IF EXISTS`),
so it is idempotent and safe to re-run; no existing data is rewritten and no rows are seeded (an empty table means the
built-in defaults in `shared/plan-price-defaults.ts` apply). Existing subscribers keep the Stripe price they subscribed
to. Rehearsal status: not yet rehearsed on a restored snapshot; the Owner rehearsal in section 2 must cover it.

#### Stuck AI GL queue claims (0172)

`0172_ai_gl_queue_claimed_at` adds the nullable `ai_gl_queue.claimed_at` (no rewrite). A worker that dies after claiming a
queue row leaves it `processing`, and the item is then never offered again. The job `gl.releaseStaleClaims` (every 5
minutes) gives back claims older than 15 minutes (`AI_GL_CLAIM_TIMEOUT_MINUTES`); it changes only `ai_gl_queue` and never
touches the journal. Rows claimed before the column existed have `claimed_at` NULL: the first sweep stamps them with the
current time, so they are released one timeout later. Manual reset (when the job is not running), same rule as the job:

```sql
-- Look first: the rows that look stuck.
SELECT id, company_id, status, journal_entry_id, claimed_at, created_at FROM ai_gl_queue WHERE status = 'processing';

-- Release those older than 15 minutes (a legacy row with NULL claimed_at is released too: check the first list).
UPDATE ai_gl_queue
   SET status = CASE WHEN journal_entry_id IS NOT NULL THEN 'auto_posted' ELSE 'pending_review' END,
       claimed_at = NULL
 WHERE status = 'processing'
   AND (claimed_at IS NULL OR claimed_at < now() - interval '15 minutes');
```

Do not set `accepted` or `rejected` by hand and do not delete journal entries: the normal accept, correct, reject and
autopilot paths adopt any draft the dead worker already created.

#### E-invoice transaction details (0173)

`0173_einvoice_transaction_details` adds the nullable `invoices.einvoice_transaction` jsonb (catalog-only: no default, no
backfill, no rewrite, no row changes). It holds the free trade zone and disclosed agent flags and their Beneficiary and
Principal IDs, set through `PUT /api/invoices/:id/einvoice/transaction` before the e-invoice is queued. A NULL column
means no transaction flags, so every existing invoice generates the same XML as before. `ADD COLUMN IF NOT EXISTS` makes a
second run a no-op. Post-migrate check: `SELECT count(*) FROM invoices WHERE einvoice_transaction IS NOT NULL;` is 0 right
after the migration. Rehearsal status: not yet rehearsed on a restored snapshot; the Owner rehearsal in section 2 must cover it.

#### Stripe payout account key column (0177)

`0177_bank_accounts_provider_key` adds the nullable `bank_accounts.provider_account_key` and the partial unique index
`uq_bank_accounts_provider_key (company_id, provider_account_key, currency) WHERE provider_account_key IS NOT NULL`. It
rewrites rows: every `bank_accounts` row whose `account_number` is exactly `stripe:<uuid>` (the old Stripe payout key) gets
`provider_account_key = account_number` and `account_number = NULL`, so the key no longer shows on Bank Accounts. The next
Stripe sync rewrites the mode-less key to `stripe:<integrationId>:<live|test>`. Duplicates of the same key and currency in
one company (a hand-copied number) are not moved except the oldest, so the index cannot fail. Re-running is a no-op.

Pre-flight, on production before migrating (expected: one row per Stripe integration and currency):

```sql
SELECT count(*) FROM bank_accounts WHERE account_number ~ '^stripe:[0-9a-fA-F-]{36}$';
```

Locking: the column add and the row rewrite take brief row and table locks on `bank_accounts` (small table); the migration
sets `lock_timeout = '5s'`, so it fails fast and can simply be re-run. Post-migrate check: the same query returns 0 and
`SELECT count(*) FROM bank_accounts WHERE provider_account_key LIKE 'stripe:%'` equals the pre-flight count.

#### Needs-review index on payment gateway events (0178)

`0178_payment_gateway_events_needs_review_idx` creates the partial index `payment_gateway_events_needs_review_idx` on `payment_gateway_events (payment_link_id) WHERE outcome = 'needs_review'` so the Invoices needs-review list (T-782, T-791) does not scan the whole table. It changes no rows. `CREATE INDEX IF NOT EXISTS` makes a second run a no-op; the build briefly blocks writes to `payment_gateway_events`, which is small.

#### Employee status-change timestamp (0179)

`0179_employees_status_changed_at` adds the nullable `employees.status_changed_at timestamp` (T-761). Payroll run approval refuses a run when an employee in it is now inactive or archived and the status changed after the run was calculated. Existing rows stay NULL (unknown) and never block approval; only changes made after the deploy are tracked. `ADD COLUMN IF NOT EXISTS` makes a second run a no-op; adding a nullable column with no default is a metadata-only change.

#### Fixed-asset counterparty TRN snapshot (0180)

`0180_fixed_assets_counterparty_trn` adds nullable `fixed_assets.buyer_contact_id`, `buyer_trn`, `supplier_vendor_id`, `supplier_name` and `supplier_trn` (T-471b). They hold the counterparty as recorded when a cash disposal or a paid capitalisation happened, and the FTA Audit File reads only these columns. Existing rows stay NULL (no backfill). The ids have no foreign key on purpose, so the snapshot survives deleting the contact or vendor. `ADD COLUMN IF NOT EXISTS` makes a second run a no-op; adding nullable columns with no default is a metadata-only change.

#### Payroll overtime basis (0181)

`0181_payroll_items_overtime_basis` adds nullable `payroll_items.overtime_basis_fils` and `overtime_manual_fils` (bigint, integer fils; T-753). Calculation stores the unprorated monthly basic the overtime hours were priced on and the manual overtime amount, so an item edit never re-prices overtime on a later salary or FX rate; a recalculation re-prices the hours on the current basic and rate and keeps the manual amount. Existing rows stay NULL (no backfill) and keep the old behaviour. Runs calculated before 0181 and still draft or calculated at deploy should be recalculated before editing; otherwise the first edit prices on the current salary and freezes it. `ADD COLUMN IF NOT EXISTS` makes a second run a no-op; nullable columns with no default are a metadata-only change.

#### Debit-note VAT registration snapshot (0182)

`0182_vendor_debit_notes_vat_registered` adds the nullable `vendor_debit_notes.vat_registered_at_posting boolean` (T-770). A stand-alone supplier debit note (no bill) records at posting whether input VAT was recoverable (company registered and the note not dated before its registration date); the T-696 audit reads it instead of the company's current setting, so a company that later becomes non-registered is not flagged for a correct 1050 credit. Existing rows and notes linked to a bill stay NULL (no backfill) and keep the old behaviour. `ADD COLUMN IF NOT EXISTS` makes a second run a no-op; a nullable column with no default is a metadata-only change.

#### Speed indexes (0183)

`0183_speed_missing_indexes` (T-1049) adds eight indexes and changes nothing else: `journal_entries (company_id, entry_number text_pattern_ops)`, `audit_logs (chain_key) WHERE seq IS NULL AND chain_key IS NOT NULL`, `invoice_payments (journal_entry_id)`, `bank_transaction_matches (company_id, journal_entry_id)`, `inventory_cost_layers (movement_id)` and `(company_id)`, `payroll_items (payroll_run_id)`, `expense_claim_items (claim_id)`. The migration runner applies the pending files in one transaction, so these are plain `CREATE INDEX` (no `CONCURRENTLY`). Each build takes a SHARE lock (writes to that table wait, reads continue) and the locks last until the migration transaction commits, not only until each index is built. The file starts with `SET LOCAL lock_timeout = '5s'` and indexes tables in the order a posting writes them (`journal_entries` first); a lock timeout or deadlock abort rolls the whole run back and is safe to re-run. `DB_STATEMENT_TIMEOUT_MS` (default 30000) is the pool's `statement_timeout` (`server/db.ts`), which the migrator's connections use: if a single index build needs longer than 30s on a very large table, raise it for the release run. Run the deploy in the release window. `IF NOT EXISTS` makes a second run a no-op.

#### Report delivery run claim key (0184)

`0184_report_delivery_run_claim_key` (T-1055) adds the nullable `company_report_delivery_runs.claim_key` and the unique index `uq_company_report_delivery_runs_claim_key (company_id, claim_key)`, so the database refuses a second run for the same scheduler window or the same retry (a report pack is never emailed twice). Nothing is read, rewritten or deleted: existing rows keep `claim_key` NULL and NULLs never collide. A nullable column without a default is a metadata-only change (a brief ACCESS EXCLUSIVE lock) and the index is built over an all-NULL column; the file sets `lock_timeout = '5s'` and is safe to re-run (`IF NOT EXISTS`). Rolling release: the previous app version inserts runs without the key (NULL), so while old and new instances overlap the old one is not protected by the claim; run the release so old instances drain quickly, and expect at most the pre-fix behaviour from them.

#### E-invoice tax-group evidence (0185)

`0185_einvoice_tax_group_memberships` (#478) creates the new table `einvoice_tax_group_memberships` (effective-dated registered VAT tax-group membership for a company or one of its contacts) and one index. No existing row is read, rewritten or deleted; the previous app version never touches the table, so a rolling release is safe. `lock_timeout = '5s'`, `IF NOT EXISTS`, safe to re-run. Behaviour: with a seller row and a buyer-contact row for the same group TRN covering the supply day, and that day between 2027-01-01 and 2028-12-31 inclusive, the invoice has no mandatory reporting deadline (delivery and voluntary issuance are unchanged). No evidence means reporting stays mandatory. Entered under Settings > Company > VAT tax group (permission `settings.company`).

#### Skipped `uq_employees_*` unique indexes (0118)

Migration `0118_x4_payroll.sql` can skip a partial unique index when it finds duplicate
employee data. The driver checks that each index is valid and unique on `public.employees`
and matches the expressions and partial predicate in the migration. A name collision can
also leave an incorrect definition in place.

If the check fails, inspect the existing definition and search the migration log for
`0118: duplicate employee`. Use the expressions and predicates in the migration to find
duplicates, then have the owner review any data or index corrections. Require a passing
rehearsal before sign-off.

Rehearsal table to fill in
and attach to the PR:

| Item                                                          | Migration   | Pre | Post |
| ------------------------------------------------------------- | ----------- | --- | ---- |
| Placeholder users removed or converted to invitations         | 0092        |     |      |
| `company_users` roles mapped to employee                      | 0092        |     |      |
| Rates flagged `legacy_unscoped` / `legacy_inverted`           | 0094        |     |      |
| Reconciliation rules deactivated                              | 0097        |     |      |
| Portal tokens hashed                                          | 0103        |     |      |
| Firm backfill (firms, members, links, grants)                 | 0108        |     |      |
| Audit rows chained as legacy                                  | 0109        |     |      |
| Total Free subscription rows                                  | 0113        |     |      |
| Companies without a subscription                              | 0113        |     |      |
| `ledger_repair_findings` / `identity_migration_findings` rows | 0090 / 0092 |     |      |
| Total migrate time, slowest file                              | all         |     |      |

The owner reviews and signs off the findings before the deploy. Findings are flagged, not repaired:
historic unbalanced entries and duplicate reversals need accountant review per tenant afterwards.

### 2e. Scripted rehearsal and the 2026-11-18 record

Build the candidate with `npm run build`. Start a dedicated PostgreSQL cluster bound to
`127.0.0.1` on a dedicated port. Obtain its system identifier from inside the disposable
instance (for example, run `SELECT system_identifier FROM pg_control_system();` through its
local admin connection). Use a local role that can read the control information and create
databases. Configure passwordless access for that role on the disposable cluster's loopback
listener. The driver verifies the identifier against the TCP connection before creating databases.

Run the boot check in an isolated environment with a disposable Redis instance bound to loopback
and `redis-cli` on the path. Production startup requires the shared throttle backend. The rehearsal uses local receipt
storage. Set `cluster_id` to the identifier you recorded and run from the repository root:

```bash
PGURL=postgres://rehearsal@127.0.0.1:55432 \
  REHEARSAL_CLUSTER_ID="$cluster_id" \
  REHEARSAL_REDIS_URL=redis://127.0.0.1:56379 \
  SNAPSHOT_FILE=./pre-release.dump OUT=./rehearsal-out \
  bash docs/release/rehearsal/rehearse.sh
```

Use a fresh `OUT` path and a trusted custom-format archive created with `pg_dump -Fc`. The
driver restores it into a new database and creates fresh backup-restore, timing, rerun and
rollback databases. Each run has a random database name prefix recorded in `steps.log`.
Dispose of the PostgreSQL and Redis instances after collecting the evidence.

The driver checks the backup and both restores, the two migration paths and their schema
equivalence, required post-migration schema, and idempotency in journal order. It runs the
production release command, pings Redis and starts the built server on a free port. It checks
both the HTTP status and response bodies from `/health/ready` and `/api/version`. A failed gate
returns a nonzero exit. Review the gate statuses in `steps.log`, the individual logs and
`schema.diff` in `OUT`, and the QA findings
before signing off. The earlier production-like run and its findings are in
[MIGRATION-REHEARSAL.md](MIGRATION-REHEARSAL.md).

## 3. Environment to set on Railway BEFORE the deploy

| Variable                                                                | Value / reason                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TOKEN_ENCRYPTION_KEY`                                                  | Random 32+ byte secret, **separate from `SESSION_SECRET`**. See "First-time TOKEN_ENCRYPTION_KEY setup" below. If unset, production boots with a warning and the vault uses `SESSION_SECRET`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `TRUST_PROXY_HOPS`                                                      | Number of proxies in front of the app (Railway: normally `1`). Needed for `req.ip` and per-IP rate limits; the server warns in production when unset and refuses `true`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `RBAC_ENFORCE`                                                          | `enforce` (default). Do not start on `report`: it reopens the audited R01-02 role hole. Keep `report` only as the rollback in section 7.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`, or `REDIS_URL` | Required on every production instance. Prefer the HTTPS REST URL and writable token (Upstash-compatible). Railway can use the TCP Redis URL (`redis://` or `rediss://`, for example `${{ Redis.REDIS_URL }}`). Missing configuration blocks startup. A Redis outage causes throttled requests to fail closed. Memory fallback is available only in development and test.                                                                                                                                                                                                                                                                                                         |
| Durable file storage                                                    | Configure a private object store as described below and set `STORAGE_STRICT=true` to require durable storage at startup.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `JWT_SECRET`, `SESSION_SECRET`, `DATABASE_URL`                          | Already required. `JWT_SECRET_ROTATED_AFTER_BACKDOOR=true` only after rotation.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `SUPPORT_INBOX_EMAIL`                                                   | Optional. The named person or shared inbox that receives callback requests, public enquiries and signed-in feedback (default `support@ticked.ae`). Notifications go through the email outbox: with no Resend/SMTP provider they are held as `blocked_no_provider` and released when one is set, so set a provider before the pilot. Must be a valid email or the server will not start.                                                                                                                                                                                                                                                                                          |
| `AUTH_PUBLIC_URL`                                                       | Public base URL used in emails and webhooks.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `FRONTEND_URL`                                                          | The public origin of the app (for example `https://app.example.com`), comma-separated extras in `CORS_ORIGIN`. In production the server refuses any request whose `Origin` is not listed (403 `ORIGIN_NOT_ALLOWED`), and browsers send `Origin` for module scripts, so **unset means every page loads blank** (all JS/CSS assets 403). `curl`-based checks do not catch it; open the site in a browser after deploy.                                                                                                                                                                                                                                                             |
| `READY_SKIP_MIGRATION_CHECK`                                            | Unset in production. `/health/ready` returns 503 (`checks.migrations: "pending"`) while the Drizzle ledger is behind `migrations/meta/_journal.json`, so a missed or failed `node dist/migrate.js` stops the new release going live (checked on first probe, then cached 60 s). If the ledger table or journal cannot be read the check logs one warning and passes. Set `1` only for PGlite or tests (reports `skipped`, still ready). `checks.migrations` values: `ok` (ledger current), `pending` (503), `unknown` (check failed open; key omitted), `skipped` (env override).                                                                                                |
| `AUTO_MIGRATE_ON_BOOT`                                                  | Keep `false` and run `node dist/migrate.js` in the release phase.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `BACKGROUND_JOBS_ENABLED`                                               | Unset (on) in production. Only the exact value `false` stops the cron scheduler and the outbox pollers. Staging sets it to `false` (with Serverless enabled in the staging dashboard) so the service can sleep when idle; the first request after sleeping takes a few seconds. HTTP serving is unaffected.                                                                                                                                                                                                                                                                                                                                                                      |
| `DISABLED_FEATURES`                                                     | Unset in normal production. For a supervised pilot set a comma list of `aiAssistant`, `payroll`, `customerPortal`, `einvoiceTransmission`, `documentIntake`, `smsMessaging`, `outboundWebhooks`, `thirdPartyConnectors`, `socialLogin` (or a plan-feature id other than `bookkeeping`/`einvoiceCore`): those areas answer 404 `FEATURE_DISABLED` on every method and vanish from the UI; their background jobs do not start. An unknown id stops boot. Recommended full pilot value: `DISABLED_FEATURES=aiAssistant,payroll,customerPortal,einvoiceTransmission,documentIntake,smsMessaging,outboundWebhooks,thirdPartyConnectors,socialLogin`. Details: docs/platform-rules.md. |
| Commit SHA on `/api/version`                                            | See below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

**Behaviour of the pilot exclusion ids when switched off and on again.** `outboundWebhooks`: webhook
events raised while it is disabled are dropped, not backfilled; deliveries queued before the disable
are held and sent on re-enable with no age cap, so expect a burst. `smsMessaging`: dunning SMS levels
skipped while disabled are settled `skipped` and are not resent after re-enable (the same trade-off
as an email "blocked" level). `socialLogin`: a user who only ever signed in with Google or Microsoft
must use password reset to sign in while it is disabled. This works: such accounts are created with a
random password hash (`auth.routes.ts`), and `/auth/forgot-password` and `/auth/reset-password` do not
exclude them; it needs a configured email provider, otherwise the owner must reset it by hand.

**Set `TOKEN_ENCRYPTION_KEY` before real data.** Admin `GET /health` reports
`checks.tokenEncryptionKey: "dedicated"` when it is set and `"derived-fallback"` (with
`tokenEncryptionKeyWarning`) when the vault falls back to a `SESSION_SECRET`-derived key. Boot does
not refuse the fallback. Moving off it later needs a re-encryption step: ciphertext written under the
fallback is not rewritten on read, so run `scripts/ops/reencrypt-vault.ts` (dry run, then `--apply`)
as described below before rotating `SESSION_SECRET`.

**First-time TOKEN_ENCRYPTION_KEY setup.** Generate a key with
`node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"` and set it as
`TOKEN_ENCRYPTION_KEY` in the Railway service variables, then redeploy. Until it is set, production
boot logs a `TOKEN_ENCRYPTION_KEY is unset` warning and `/health` (authenticated detail) reports
`checks.tokenEncryptionKeyConfigured: false`; the vault encrypts with a key derived from
`SESSION_SECRET`. Existing ciphertext: after the key is set, the vault still decrypts values written
with the `SESSION_SECRET` fallback (same cipher, tried second), and new writes use the new key.
Old ciphertext is **not** re-encrypted automatically (values already prefixed `enc:v1:` are kept as
they are, and MFA TOTP secrets, webhook secrets, backup snapshots and e-invoice credentials are written
once). After the key is set, run the re-encrypt script **inside the running Railway service**: `railway ssh`
into the app service, then `node dist/reencrypt-vault.js` (dry run) and later `node dist/reencrypt-vault.js --apply`.
`npm run build` bundles the script to `dist/reencrypt-vault.js` (tsx is a devDependency and the image ships
only `dist`), so no checkout or `npx tsx` is needed there. Inside the service it uses the service's private
`DATABASE_URL` and its own `TOKEN_ENCRYPTION_KEY`, so it sees exactly what the app sees. Do **not** use
`railway run` from a laptop: it injects the private `*.railway.internal` `DATABASE_URL`, which does not
resolve outside Railway (switching to `DATABASE_PUBLIC_URL` would work, but only from a checkout of the exact
deployed commit, with the production key on a laptop; avoid it). After each deploy that should carry it, run the
dry run on **staging** first and record the counts (evidence row below), then repeat on production. It is
read-only by default: it prints the database host and name and which keys are present (booleans
only), then counts. Run that dry run first and check the mix looks right (some `reencrypted`, and
`failed=0`), then repeat with `--apply`. `--apply` is refused when neither
`TOKEN_ENCRYPTION_KEY_PREVIOUS` nor `SESSION_SECRET` is present, or when the dry run shows
`alreadyPrimary=0` with `failed>0` (a likely wrong key). It refuses to run unless the key is set,
rewrites only values that the previous or `SESSION_SECRET` key opens (never plaintext, one short
guarded transaction per row; a row changed meanwhile counts as `conflict`), covers
`users.mfa_secret_enc`/`mfa_pending_secret_enc`, `webhook_endpoints.secret`,
`ecommerce_integrations` tokens and `backups.data_snapshot`, and exits 1 on any `failed` or
`conflict`. Re-run `--apply` until it reports `reencrypted=0`, `conflict=0` and `failed=0`; only then
is `SESSION_SECRET` rotation safe. The `SESSION_SECRET` fallback stays accepted while
`TOKEN_ENCRYPTION_KEY` is set; removing it is a later step after the script has run in production. If
the first `--apply` is refused because one value is undecryptable and `alreadyPrimary=0`, find the
table and column from the per-column counts, repair or null that single value (the script fails
closed), and re-run. E-invoice company
credentials live in env variables or mounted files, not the database: re-seal them offline with
`sealCompanyCredentials` after any key change.

**Rotating TOKEN_ENCRYPTION_KEY.** (1) Move the current value to `TOKEN_ENCRYPTION_KEY_PREVIOUS`
(decrypt-only, 32+ chars, tried after the primary and before the `SESSION_SECRET` fallback); (2) set
the new `TOKEN_ENCRYPTION_KEY`; redeploy; (3) run `scripts/ops/reencrypt-vault.ts` (dry run, then `--apply`) until
it reports `reencrypted=0`, `conflict=0`, `failed=0`; (4) remove `TOKEN_ENCRYPTION_KEY_PREVIOUS` and redeploy. Do not skip step 3: removing the
previous key first makes the affected ciphertext unreadable and integrations must be reconnected. A
key shorter than 32 characters is unusable: production logs a distinct warning and `/health` reports
`tokenEncryptionKeyConfigured: false`. If `TOKEN_ENCRYPTION_KEY` leaks, rotate as above; anyone holding
the old key can still read backups made before the rotation, so also reconnect integrations and have
users re-enrol MFA.

**File storage.** Firm VAT evidence uploads and downloads require a private object store. Set
`BLOB_READ_WRITE_TOKEN` for a private Vercel Blob store, or set `S3_BUCKET`, `S3_ACCESS_KEY_ID`, and
`S3_SECRET_ACCESS_KEY` with `S3_REGION` for AWS S3 or `S3_ENDPOINT` for an S3-compatible service such as
R2. A Railway volume alone cannot serve firm VAT evidence.

Before switching traffic, copy existing `uploads/vat-workpapers/` files into the private store.
Preserve the stored object keys with S3-compatible storage, or update the attachment references to
the corresponding private Blob URLs. Verify downloads of existing evidence through the authorized
VAT workpaper route.

**Time zone.** The server process always runs in `TZ=UTC` (the Dockerfile and both compose files set
it, and `server/config/pin-timezone.ts` pins it at startup even when the host says otherwise).
Timestamp columns carry no zone and node-pg reads them in the process zone, so any other zone shifts
every trial end by hours. Dates people read are formatted in `Asia/Dubai` explicitly. Do not set
`TZ` to anything else on Railway.

**Production boot checks (PR #324).** When `NODE_ENV=production` (or `VERCEL=1`, which counts as production),
`validateEnv` in `server/config/env.ts` refuses to start unless `FRONTEND_URL` is set and Redis is configured
(`REDIS_URL`, or both `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`). The process exits after writing
`Production environment validation failed:` and a list of the missing variables to stderr, so the release deploy
fails its health checks. A missing `AUTH_PUBLIC_URL` is only a warning (auth links may use the wrong origin).

**Commit SHA.** `/api/version` (served from `server/app.ts`, not `server/index.ts`) returns
`commit: process.env.VERCEL_GIT_COMMIT_SHA || process.env.RAILWAY_GIT_COMMIT_SHA || process.env.COMMIT_SHA || null`,
so `VERCEL_GIT_COMMIT_SHA` wins when it is set. On Railway it is normally unset, so compare the `commit` field with
the merged SHA (it is `RAILWAY_GIT_COMMIT_SHA`, or `COMMIT_SHA` if you set it). If a stray `VERCEL_GIT_COMMIT_SHA`
variable exists on the service, remove it or `commit` will show that value instead. Railway injects `RAILWAY_GIT_COMMIT_SHA` for GitHub-triggered deploys, and the
Dockerfile re-exports it as a build ARG. It is `null` on a local build and on a CLI deploy (`railway up`)
that has no git metadata. If it is `null` after deploy, set `COMMIT_SHA=<full or short sha>` as a service
variable and redeploy. The smoke test below fails when the SHA does not match, so confirm it first.

Feature variables stay unset until proven (section 9): `EINVOICE_PROVIDER`, `ACUBE_*`,
`EINVOICE_INBOUND_WEBHOOK_SECRET`, Stripe keys, email provider. Unset any `ZATCA_*` variables: Saudi ZATCA was removed in STEP2 and
nothing reads them any more.

**Platform admins must have MFA before this deploy (R4-01).** Every `/api/admin/**`, `/api/internal/**`
and other admin-only route (exchange-rate admin, `/api/analytics/dashboard`) now answers 403
`MFA_ENROLLMENT_REQUIRED` to a platform admin (`users.is_admin`) who has not enrolled an authenticator;
the client sends them to Settings > Security. Admin writes always need a code verified within
`MFA_STEP_UP_WINDOW_MINUTES` (default 10). Before merging, list the admins
(`SELECT email, mfa_enabled FROM users WHERE is_admin ORDER BY 1;`) and have each one enrol in Settings >
Security while the old build is still live. Account routes (`/api/auth/*`) stay reachable without MFA, so
an admin who is locked out can always enrol.

**Break-glass if the only admin loses their authenticator and recovery codes.** The admin surface is
closed to them, but enrolment is not: reset their second factor in the database, then they sign in
with the password and enrol again in Settings > Security (no admin route is needed for that):

```sql
UPDATE users SET mfa_enabled = false, mfa_secret_enc = NULL, token_version = token_version + 1
 WHERE lower(email) = lower('owner@example.com') AND is_admin;
DELETE FROM user_mfa_recovery_codes WHERE user_id = (SELECT id FROM users WHERE lower(email) = lower('owner@example.com'));
```

Run it as the database owner (Railway Postgres shell), record why in the incident log, and check the
audit chain afterwards. To regain admin rights entirely, `scripts/ops/platform-owner.ts` grants the
platform owner role (and the account still has to enrol MFA before the admin routes open).

## Railway service settings

Railway Config as Code (`railway.json`) stops being read on 2027-01-01 and the replacement has no keys for
serverless, restart policy or builder, so these settings live in each environment's Railway dashboard. The
dashboard is the source of truth. `deploy/railway-service-settings.json` is the checked-in record; update it
in the same PR as any dashboard change. `scripts/check-client-bundle-hygiene.mjs` (part of `npm run check`)
guards the record and fails if a root `railway.json` or `railway.toml` reappears.

| Setting             | Production                                | Staging                | Dashboard location |
| ------------------- | ----------------------------------------- | ---------------------- | ------------------ |
| Builder             | Dockerfile                                | Dockerfile             | Settings > Build   |
| Dockerfile path     | `Dockerfile`                              | `Dockerfile`           | Settings > Build   |
| Runtime             | V2                                        | V2                     | Settings > Deploy  |
| Replicas            | 1                                         | 1                      | Settings > Deploy  |
| Pre-deploy command  | `node dist/migrate.js`                    | `node dist/migrate.js` | Settings > Deploy  |
| Start command       | `node --enable-source-maps dist/index.js` | same                   | Settings > Deploy  |
| Healthcheck path    | `/health/ready`                           | `/health/ready`        | Settings > Deploy  |
| Healthcheck timeout | 120 s                                     | 120 s                  | Settings > Deploy  |
| Restart policy      | On Failure, 10 retries                    | On Failure, 10 retries | Settings > Deploy  |
| Serverless (sleep)  | Off                                       | On                     | Settings > Deploy  |

The healthcheck path is `/health/ready` because it returns 503 when the database fails, and when a configured Redis throttle store fails: an unready service is held back (a new deploy never takes traffic and the previous one keeps serving) instead of answering 503s silently. The 120 s timeout lets a boot with a slow database still pass. `/health/live` stays the liveness probe for external monitoring. Railway does not read `deploy/railway-service-settings.json`: the owner must set the dashboard healthcheck path and timeout to match it (Settings > Deploy); this is not done by this change. `tests/unit/railway-healthcheck.test.ts` (T-233) keeps the record on `/health/ready`.

### One-time cutover from railway.json (2026-11)

Do this per environment, staging first. Until the dashboard values are set, an environment has no pre-deploy
command, so migrations are bridged through boot.

1. Before the commit that removes `railway.json` deploys to the environment, set `AUTO_MIGRATE_ON_BOOT=true`
   on it so migrations run at boot while no pre-deploy command exists.
2. Deploy the commit.
3. In that environment's dashboard set the pre-deploy command, start command, healthcheck path and timeout,
   restart policy On Failure with 10 retries, and Serverless (staging only), per the table above.
4. Remove `AUTO_MIGRATE_ON_BOOT` and redeploy.
5. Verify `/api/version`, `/health`, and that Settings no longer says "The value is set in /railway.json".

## 4. Deploy

1. Green CI on the PR (check, lint, coverage ratchet, audit gate, Railway install path, strict API
   coverage, build, bundle budget, `test:db`, boot gate, perf budget).
2. Take the verified backup (section 1) immediately before.
3. Merge to `main` (Railway deploys from `origin/main`). Railway runs `node dist/migrate.js` in the release phase.
4. Watch the deploy log for migration errors; `/health/live` then `/health/ready` must be 200. If the deploy
   fails its health checks and the log says `Production environment validation failed`, a required variable
   is missing: see section 3 (production boot checks) and section 7.

## 5. Post-deploy checks

```
curl -s https://<host>/health/live                 # 200, process is up (no database call)
curl -s https://<host>/health/ready                # 200 only when the database answers (503 degraded otherwise; alias /readyz)
curl -s https://<host>/health                      # 200/503 on the database check; status only for anonymous callers
curl -s https://<host>/api/version                 # commit must equal the merged sha
SMOKE_READ_ONLY=true SMOKE_EXPECTED_COMMIT=<short-sha> npm run smoke:prod -- https://<host>
SMOKE_BASE_URL=https://<host> SMOKE_EMAIL=<smoke user> SMOKE_PASSWORD=<password> \
  SMOKE_EXPECTED_COMMIT=<short-sha> npm run smoke:prod:routes
```

Pilot candidate check (optional, writes a few synthetic rows into a pilot test company, never a
customer's): `BASE_URL=https://<host> PROBE_COMPANY_ID=<id> PROBE_OWNER_EMAIL=... node scripts/pilot/probe-p04-p06.mjs`
(plus the `PROBE_*` account variables listed in its header; credentials are never printed). It
covers reconciliation roles, duplicate receipts, disabled intake routes and firm-staff access
(rehearsed in CI by `tests/db/pilot-p04-p06-rehearsal.test.ts`).

### Vault re-encrypt dry run (T-716, staging first)

Needs a deployed commit that contains `dist/reencrypt-vault.js` (T-716) and `TOKEN_ENCRYPTION_KEY` set on the
service. On the **staging** app service run `railway ssh`, then `node dist/reencrypt-vault.js` (no `--apply`).
It prints the target host and database name, which keys are present (booleans only) and counts per column,
never values. Paste the `total:` line into the table, then repeat on production before launch. `--apply` is
a separate, later step (see section 3); it must be finished before any `SESSION_SECRET` rotation.

| Date | Environment | Commit | scanned | reencrypted (would rewrite) | alreadyPrimary | failed | conflict | By  |
| ---- | ----------- | ------ | ------- | --------------------------- | -------------- | ------ | -------- | --- |
| \_   | staging     |        |         |                             |                |        |          |     |
| \_   | production  |        |         |                             |                |        |          |     |

### Pilot exclusion probe (P03)

Proves the pilot exclusions (`DISABLED_FEATURES`) are active on the deployed candidate. No credentials
are needed: the exclusion gate answers `404 FEATURE_DISABLED` before authentication, and the probe only
sends GET requests that cannot mutate anything.

```
node scripts/ops/pilot-exclusion-probe.mjs --base https://<host> --expect-sha <deployed candidate sha> [--json out.json]
```

It probes representative routes (plain, row-id, percent-encoded, mixed-case and a malformed path that must
answer `400 BAD_PATH_ENCODING`) for each of the nine groups, plus core routes that must stay up
(`/health/live` 200, `/api/version` 200, bookkeeping routes 401 not 404). It prints a table
(group, method, path, expected, actual, PASS/FAIL/SKIPPED), prints the deployed commit from `/api/version`
and fails the run when it does not match `--expect-sha` (required: the `release/pilot-1` commit you deployed). Exit code 1 on any FAIL or a commit mismatch.
On Railway the malformed-path row is reported SKIPPED: the Railway edge answers 502 to a malformed percent sequence before the app sees it (checked against production on 5 Dec 2026; the app does not restart). `smsMessaging` has no HTTP surface and is reported SKIPPED: confirm it is in the deployed
`DISABLED_FEATURES`. Optionally set `PROBE_BEARER_TOKEN` (environment variable only; never printed or
written) to also check that an authenticated core route answers 200; without it that row is SKIPPED.
Unit coverage: `tests/unit/pilot-exclusion-probe.test.ts`.

Ongoing monitoring: [UPTIME-WATCHDOG.md](UPTIME-WATCHDOG.md) (5-minute GitHub Actions check that opens a `PRODUCTION DOWN` issue).

The route crawl is read-only and creates no accounting records. Then re-run the section 2b queries on
production and compare with the rehearsal. Run `npm run security:verify-prod` inside the Railway
network (SSH) once a key is registered.

## 6. Tenant communications (deploy day)

- **FX rates (0094):** rates entered before the migration on a multi-company database are
  `legacy_unscoped` and ignored by lookups. Tell tenants to re-enter their exchange rates; inverted
  manual rows were rewritten.
- **Invitations (0092):** placeholder users created by the old team invite became pending
  invitations with a new token that is never shown. Inviters must re-send pending invitations.
- **Reconciliation rules (0097):** rules with an unknown match type or no GL account were
  deactivated. Rules created before this release have no GL account, so on the first deploy that is
  every active rule. Tenants choose an account for each in Banking and re-enable it. Customer notice (EN and AR, owner
  sends; draft only): [CUSTOMER-NOTICE-0097.md](CUSTOMER-NOTICE-0097.md).
- **Customer portal links (0103):** existing links keep working but expire within 90 days.
- **Roles (0092):** free-text roles were mapped (`cfo`/`manager` to admin, read-only to viewer,
  anything else to employee). Tell owners to review team roles.
- **Free plan:** the Free plan allows 20 invoices a month (the gate, the 0113 row and public copy agree).

## 7. Rollback

- **Release deploy fails health checks, stderr says `Production environment validation failed`:** not a
  code or data fault. Set the missing variable(s) listed in the log (`FRONTEND_URL`; `REDIS_URL` or
  `UPSTASH_REDIS_REST_URL` plus `UPSTASH_REDIS_REST_TOKEN`) and redeploy. If the Railway service has a healthcheck
  path set (use `/health/ready`), Railway keeps the previous deployment serving meanwhile; confirm this in the
  service settings before the release. Do not work around it with `NODE_ENV` changes. `AUTH_PUBLIC_URL` missing is only a warning.
- **Authorization surprises** (a legitimate user is denied): set `RBAC_ENFORCE=report` and redeploy or
  restart. This is a one-variable rollback; it logs would-be denials instead of blocking, so use it
  only briefly and set it back to `enforce`.
- **Application regression without data damage:** redeploy the previous Railway release. The
  migrations are additive and idempotent; the previous code runs against the new schema only where
  columns were added, so check before relying on it.
- **Data damage or a failed migration:** stop the app, restore the verified backup from section 1
  (`pg_restore` into a fresh database, switch `DATABASE_URL`, redeploy the previous release). Data
  written after the backup is lost; capture it first if needed. Verify with the section 5 smoke tests.

## 8. Findings review after deploy

Work `ledger_repair_findings` per tenant with an accountant; they are flagged, not repaired.

## 9. Doc-derived or external, not certified by this deploy

A-Cube e-invoicing (built from documentation only; stays off until proven in the A-Cube sandbox with
owner credentials), email provider (runs stay `blocked_no_provider` until configured), Stripe billing
and online payments, WPS SIF (bank acceptance), GPSSA, gratuity and corporate-tax rules (adviser
sign-off), FAF export (check against the current FTA specification). The e-invoice mandate dates
are assumptions shown as guidance in the UI; confirm them with the MoF and FTA. The report-by date is
an estimate only: 14 calendar days from the supply or invoice date, whichever is earlier. It is not the
statutory deadline (MD 197/2026 Art 6 is understood to allow 14 business days from the transaction date;
the paragraph number and the definition of business day are not verified against the decision text), and
no invoice is marked overdue from it. `EINVOICE_REPORT_WINDOW_DAYS` can only shorten the window (values
above 14 are ignored). A statutory calculator will be built only when the decision text is filed under
`docs/` with the article quoted, the transaction date is wired into the calculation, and the owner has
named a UAE public-holiday source. The PR description must say so, so "394 fixed" is not read as "certified".

**STEP4 checkout.** Stripe uses the company's existing product trial deadline when at least 48
hours remain. Otherwise checkout starts a paid subscription immediately. A qualifying referral
still discounts the first paid invoice even if the trial has expired.

**Production registration (R4-04).** Production refuses to boot unless `TURNSTILE_SECRET_KEY` and
`TURNSTILE_SITE_KEY` are both set; CAPTCHA verification fails closed (a missing token, a rejected
token or an unreachable verifier refuses signup, password reset and the public enquiry forms).
Self-hosted/on-prem installs that cannot use Turnstile must set `CAPTCHA_DISABLED_ACK=true`; the
server then boots with a loud `WITHOUT bot protection` warning. Production with `STRIPE_SECRET_KEY`
set also refuses to boot without `STRIPE_WEBHOOK_SECRET` (and, when `INVOICE_PAYMENTS_ENABLED` is
on, a webhook secret for invoice payments). CI and rehearsal boots set `CAPTCHA_DISABLED_ACK=true`.

### 9a. Migration 0117 and the e-invoice provider switch

Migration `0117_e2_einvoice_complyance.sql` (journal idx 116) adds the nullable column
`einvoice_legal_entities.provider_details jsonb`. It is additive and idempotent (`IF NOT EXISTS`);
safe to re-run, no data rewrite, no lock beyond a brief catalog change. Rehearse it with the rest of
0089 through 0173 in journal order, then run it a second time to confirm it is a no-op. Do the same for 0160 to 0173 (see section 2d): each uses `IF NOT EXISTS`, `DROP ... IF EXISTS` or `CREATE OR REPLACE`, so a second run changes nothing (0160 drops only unique indexes that are not the primary key, and none remain after the first run).

One provider is active at a time, selected by `EINVOICE_PROVIDER` (unset = e-invoicing off; a
provider that is selected but not fully configured stays hidden/"Not connected"):

| `EINVOICE_PROVIDER` | Required env                                                             | Optional env                                                                                                                                                                                                                   |
| ------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `acube`             | `ACUBE_ENV` (`sandbox` or `production`), `ACUBE_EMAIL`, `ACUBE_PASSWORD` | `ACUBE_WEBHOOK_BASE_URL`, `ACUBE_WEBHOOK_TOKEN`, `ACUBE_WEBHOOK_TOKEN_HEADER`, `ACUBE_SIGNATURE_PUBLIC_KEY`, `ACUBE_WEBHOOK_MAX_AGE_SECONDS`, `ACUBE_INVOICE_SUBMIT_PATH`, `ACUBE_CREDIT_NOTE_SUBMIT_PATH`, `ACUBE_TIMEOUT_MS` |

Keep secrets (`ACUBE_PASSWORD`) in the secret store. To switch provider: change `EINVOICE_PROVIDER`, restart;
existing
submissions keep their stored provider id and are not migrated.

To remove the provider that was not signed, follow `docs/einvoicing-providers.md` ("Discarding A-Cube"): delete the listed files, edit the listed registrations, locale keys and
env, and unset that provider's env vars. Migrations stay (0117 is kept either way).
