# Backup & Restore Drill (runbook)

> Phase R deliverable. The app already ships a checksum-verified, transactional
> restore path (`server/routes/backups.routes.ts`, E2E-tested). This runbook
> defines the **two backup layers**, the **drill cadence**, and the
> **verification steps** so "we have backups" becomes "we have _tested_
> backups." Owner-run — requires the live DB / Railway access.

## Targets (private beta)

- **RPO (max data loss): 24h.** Daily platform snapshot + on-demand app backups.
- **RTO (max downtime to restore): 4h.** Single-replica beta; restore-and-redeploy.
- Revisit both downward (RPO ≤1h via PITR, RTO ≤1h) before GA / paid SLAs.

## Two backup layers

1. **Platform layer — Railway/managed Postgres snapshots.** Automatic daily
   snapshots by the provider. This is the disaster-recovery floor (host loss,
   accidental `DROP`, corruption). Confirm snapshots are enabled and note the
   retention window in the Railway dashboard (Postgres, Backups; record each
   schedule and how long it is kept in the drill log). Restoring a snapshot is in
   place, so it is a disaster-recovery tool, not a test. For point-in-time needs, take a
   manual `pg_dump` before any risky migration:
   ```
   # run from an env that can reach the DB; never commit the dump
   pg_dump "$DATABASE_URL" -Fc -f backup-$(date +%Y%m%d-%H%M).dump
   ```
2. **Application layer — in-app backup/restore.** `backups.routes.ts` produces a
   checksum-verified logical backup and restores it transactionally in FK order
   (`onConflictDoNothing`), respecting the 5-year retention guard. This is for
   per-company recovery and integrity re-checks, not host-level DR.

## Drill cadence

- **Weekly (beta):** restore the latest **app** backup into a scratch/staging
  DB and run the verification checklist below. ~15 min.
- **Monthly:** run the Railway restore drill below (`railway-restore-drill.sh`:
  dump production with the read-only role, restore into a separate scratch
  database, run the checklist, boot the app on the copy, smoke-test login + a
  financial report).
- **Always before** a destructive migration or a bulk data operation: take a
  manual `pg_dump` (layer 1) first.
- Log each drill (date, layer, source timestamp, restore duration, pass/fail) in
  the table at the bottom — this is the audit evidence that RPO/RTO are real.

## Verification checklist (after any restore)

- [ ] Restore completed without error; row counts for `journal_entries`,
      `journal_lines`, `invoices`, `invoice_payments` match (±expected delta) the
      source snapshot.
- [ ] **Ledger balances:** for a sample company, total debits = total credits
      across `journal_lines` (the core invariant). Quick check:
      `sql
    SELECT je.company_id,
           ROUND(SUM(jl.debit) * 100)::bigint  AS dr_fils,
           ROUND(SUM(jl.credit) * 100)::bigint AS cr_fils
    FROM journal_lines jl
    JOIN journal_entries je ON je.id = jl.entry_id
    GROUP BY je.company_id
    HAVING ROUND(SUM(jl.debit) * 100) <> ROUND(SUM(jl.credit) * 100);
    `
      Expect **zero rows**.
- [ ] A balance sheet + P&L render for a sample company and tie to pre-backup
      figures.
- [ ] Auth works (one login) and the activity-log endpoint returns recent rows.
- [ ] Checksum reported by the app backup matches on restore (app layer).

## Restore procedure (summary)

- **App layer:** use the in-app restore endpoint against the target DB; it
  re-inserts missing rows in FK order and is idempotent (`onConflictDoNothing`).
- **Platform layer (real disaster recovery):** Railway's snapshot restore is
  **in place**: it overwrites the live Postgres volume. It is therefore **not an
  isolated test** and must never be used to rehearse. Use it only for a real
  recovery, after a fresh `pg_dump` of the current state (when the database still
  answers). To test that backups are usable, run the Railway restore drill below,
  which restores a `pg_dump` into a separate scratch database and never touches
  the live one. After a real restore, run `npm run migrate` if the snapshot
  predates the latest migration, then smoke-test before reopening traffic.
- **Self-hosted stack only:** `scripts/ops/restore-drill.sh` drills the Docker
  compose deployment (age-encrypted dumps from `scripts/ops/backup.sh`). It does
  not apply to Railway.

## Railway restore drill (T-714)

Kit: `scripts/ops/railway-restore-drill.sh`. Rehearsed in CI on synthetic data by
`.github/workflows/backup-rehearsal.yml` (dump, restore, counts, balance query,
migrations ledger, app boot and `/health/ready` on the copy). The production run
needs the owner's read-only role, which does not exist until the owner creates it.

**1. Read-only role (owner, once).** Run as the database admin; replace the
placeholder, never commit the password, and keep the URL in a password manager.
Use the **public proxy** host (Railway Postgres, Connect, Public Network); the
private `*.railway.internal` host does not resolve outside Railway.

```sql
CREATE ROLE backup_ro LOGIN PASSWORD '<set-by-owner>';
GRANT CONNECT ON DATABASE railway TO backup_ro;   -- the database name Railway shows
GRANT pg_read_all_data TO backup_ro;              -- PostgreSQL 14+: SELECT on all tables and sequences
ALTER ROLE backup_ro SET default_transaction_read_only = on;
ALTER ROLE backup_ro CONNECTION LIMIT 3;
```

The same role feeds the nightly dump below. Drop it (`DROP OWNED BY backup_ro;
DROP ROLE backup_ro;`) if the URL leaks.

**2. Scratch database.** An empty PostgreSQL database of the same major as production
(PG_CLIENT_MAJOR, now 17) that is **not** the live one: for example a throwaway second
Postgres service in the same Railway project and region (delete it afterwards), or a
local PostgreSQL 17 server. Customer data is restored
into it, so keep it inside the UAE-resident footprint and delete it, and the dump
(the script removes it on exit unless `DRILL_KEEP_DUMP=1`), when the drill is done.
**The machine that runs the drill holds plaintext customer data** (the dump and
the scratch copy): it needs an encrypted disk, a UAE footprint and a person who
deletes the dump and the scratch database afterwards. The script keeps the source
server's own error messages in a local file and prints only a scrubbed first
line, because Actions and terminal logs can be shared.

**3. Run.** From a machine with the PostgreSQL client tools of the same major as
production (PG_CLIENT_MAJOR, now 17; each tool must be at least the server's major):

```
SOURCE_DATABASE_URL='<read-only role public URL>' \
SCRATCH_DATABASE_URL='<scratch database URL, same major>' \
DRILL_EVIDENCE_FILE=drill-evidence.txt \
bash scripts/ops/railway-restore-drill.sh
```

Set PG_CLIENT_MAJOR only to change the major (for example 16 for a self-hosted server
still on 16); the script refuses a client older than the source or the scratch server.

It refuses when the scratch host and database equal the source, when the scratch
database is not empty, or when the client or scratch version is older than the
source. It runs `pg_dump -Fc --no-owner --no-privileges`, records size and
sha256, `pg_restore --no-owner --no-privileges --exit-on-error`, compares row
counts of the key tables (source before and after the dump against the copy, so
a live source that moves during the dump is not a false failure), runs the ledger
balance query from the checklist below (the same text on `origin/main` and the
integration branch; expects zero rows), compares the `drizzle.__drizzle_migrations`
count and last id, and prints an evidence block with counts and totals only.
Set `DRILL_BOOT_APP=1` (after `npm run build`, with the app's own required
settings such as `SESSION_SECRET` and `JWT_SECRET` in the environment) to boot
`node dist/index.js` on the copy and require `/health/ready` to answer 200; that
process is started under `env -i` with an allow-list only (`PATH`, `HOME`,
`NODE_ENV`, `DATABASE_URL` set to the scratch URL, `PORT`, `SESSION_SECRET`,
`JWT_SECRET`, `TOKEN_ENCRYPTION_KEY` and `TOKEN_ENCRYPTION_KEY_PREVIOUS` when
set, `BACKGROUND_JOBS_ENABLED=false`, `DOTENV_CONFIG_PATH=/dev/null`). Nothing
else from your shell (mail, payment, AI, webhook or e-invoice credentials, the
source URL) reaches it and a `.env` file is not read. That is the whole guarantee:
it is a restricted environment, not a sandbox, so use throwaway secrets for
`SESSION_SECRET` and `JWT_SECRET`, and do not add provider variables to the
drill shell.

**4. Manual, on the booted copy.** One login, and one balance sheet for a sample
company that ties to the live figure. Record both in the drill log.

**5. Record.** Fill the drill log row below with the evidence block values, and
record the Railway retention windows read from Railway, Postgres, Backups (the
schedules enabled and how long each is kept: daily, weekly, monthly). Then update
RELEASE-REGISTER S07.

Evidence block fields to copy into the log: `timestamp_utc`, `dump_bytes`,
`dump_sha256`, `dump_seconds`, `restore_seconds` (the measured RTO inputs),
`source_server`, row counts, `unbalanced_companies`, migrations source and
scratch, `app_boot`, `result`.

## Nightly off-Railway backup (T-715)

Kit: `scripts/ops/railway-backup.sh` run by `.github/workflows/nightly-db-backup.yml`
(22:30 UTC, 02:30 Dubai, plus manual `workflow_dispatch`). It does
`pg_dump -Fc | age -r <recipient>`, writes a sha256 file, uploads both to
`s3://<bucket>/muhasib/db/<UTC timestamp>.dump.age(.sha256)`, checks the stored
size, prunes objects older than 30 days (the Railway workflow sets 14), enforces
the optional size cap `BACKUP_MAX_TOTAL_BYTES` (see Retention), and refuses unless `BACKUP_REGION` is
exactly `uae` or `r2`. The Railway kit sets `r2`: the target is **Cloudflare R2**.
With `r2` and an S3 endpoint, the script refuses any endpoint that is not
`https://<account id>.r2.cloudflarestorage.com` (or `.eu.r2.cloudflarestorage.com`),
before any connection or upload. On failure the workflow opens or updates a GitHub issue titled `NIGHTLY BACKUP FAILED` (label
`backup-failure`) and closes it after the next good run. `backup-rehearsal.yml`
runs the same script into a local directory with a throwaway age key, then
decrypts, verifies the checksum and restores it (the "one restore of such a dump").

**Storage decision (owner, 2026-12-10).** The Railway database is hosted in US East
and the owner is an e-invoicing reseller. The nightly dump is therefore stored on
**Cloudflare R2**, which is outside the UAE. The dump is produced on a GitHub-hosted
runner (also outside the UAE), piped straight into `age` (no plaintext on disk),
and only the encrypted `.age` file is uploaded to R2. The owner accepted storing
these backups on R2 on 2026-12-10. This runbook does not claim legal or regulatory
compliance for that choice. Self-hosted installs (`scripts/ops/backup.sh`,
`SELF-HOSTING.md`) keep the UAE-only rule and are not changed by this decision.

**What the owner sets** (repository Settings, Secrets and variables, Actions;
names only here, never paste values into issues, chat or commits):

| Kind     | Name                          | What                                                                                       |
| -------- | ----------------------------- | ------------------------------------------------------------------------------------------ |
| Secret   | `BACKUP_DATABASE_URL`         | read-only role URL, Railway public proxy host                                              |
| Secret   | `BACKUP_AGE_RECIPIENT`        | age PUBLIC recipient (`age1...`), never the identity                                       |
| Secret   | `BACKUP_S3_ENDPOINT`          | `https://<account id>.r2.cloudflarestorage.com` (the R2 S3 API endpoint of the account)    |
| Secret   | `BACKUP_S3_BUCKET`            | the R2 bucket name (one bucket for the backups)                                            |
| Secret   | `BACKUP_S3_REGION`            | `auto` (R2's region value)                                                                 |
| Secret   | `BACKUP_S3_ACCESS_KEY_ID`     | R2 API token key id, **Object Read & Write** scoped to that one bucket (see Retention)     |
| Secret   | `BACKUP_S3_SECRET_ACCESS_KEY` | its secret                                                                                 |
| Variable | `BACKUP_ENABLED`              | `true` turns the schedule on; unset, the scheduled run is skipped                          |

**Age key custody.** Generate the key pair on an offline machine
(`age-keygen -o muhasib-backup.key`; the public recipient is printed). The
identity file stays offline in the owner's vault (print or hardware token, with a
second sealed copy); only the public `age1...` recipient goes into GitHub. A
backup nobody can decrypt is worthless, so test the identity with the restore
below before relying on it, and never store the identity in GitHub, Railway or the
bucket.

**R2 setup (owner, in the Cloudflare dashboard).** Create one R2 bucket for the
backups. Create an R2 API token with **Object Read & Write** permission scoped to
that bucket only; its S3 access key id and secret go into the two `BACKUP_S3_*`
secrets above. The S3 endpoint is `https://<account id>.r2.cloudflarestorage.com`
and the region is `auto`. Do not paste the token into issues, chat or commits.

**Retention.** R2 tokens cannot be given "delete" alone, and R2 has no S3 object
versioning. The workflow's token can therefore delete the backups it wrote, so
protect them with an **R2 bucket lock rule** instead:

- A lock rule on the prefix `muhasib/db/` with a retention of **7 days**.

Do **not** add a lifecycle rule that expires backups by age. A skipped nightly run
raises no issue, so if the job quietly stopped, such a rule would delete every
backup, including the last good one. The script prunes only after a successful
upload, so when the job stops, the existing backups stay. The lock rule is set by
the owner in the dashboard; record it in the drill log. The bucket is `ticked-db-backups`, created
2026-12-10, private. The workflow sets `BACKUP_RETENTION_DAYS=14`, so the script's own
prune is the normal control (the script's default stays 30). If a delete fails, it is
skipped with a `::warning::` (the run still succeeds); the size cap below is the
backstop for storage. A leaked token can still write or delete objects that are not
locked, so rotate the token if it leaks.

**Size cap (R2 free tier, 10 GB).** The Railway workflow sets
`BACKUP_MAX_TOTAL_BYTES=8000000000` (8 GB), because the owner never wants to exceed
R2's free 10 GB and the bucket holds only these backups. The cap counts every
object in the bucket, not only the prefix, and the listing covers all pages (a failed
listing is a failure). Before the upload, if the existing objects plus the new dump
and its checksum would exceed the cap, the script deletes the oldest backup pairs
(`muhasib/db/<timestamp>.dump.age` and its `.sha256`, nothing else) until it fits. It
never deletes the newest 7 dumps. If pruning cannot make it fit, the run fails
**before** deleting or uploading anything, with a message that the cap is reached and
existing backups are kept; the failure issue then alerts. In that case move backups
to another store or raise the cap with the owner's decision. An unset cap means no cap
(the default for other uses); a non-numeric value is refused. The rehearsal tests this
on a local directory.

**Failed uploads and multipart debris.** A failed upload must not leave incomplete
multipart uploads counted against the bucket. Keep R2's default **abort incomplete
multipart uploads** lifecycle rule on the bucket, and do not remove it.

**Restore from the bucket** (on a machine with `age`, the PostgreSQL client tools
of the same major as production (PG_CLIENT_MAJOR, now 17) and the identity file):

```
aws s3 cp --endpoint-url "$ENDPOINT" "s3://$BUCKET/muhasib/db/<ts>.dump.age" .
aws s3 cp --endpoint-url "$ENDPOINT" "s3://$BUCKET/muhasib/db/<ts>.dump.age.sha256" .
sha256sum -c <ts>.dump.age.sha256
age -d -i muhasib-backup.key -o restore.dump <ts>.dump.age
pg_restore --no-owner --no-privileges --exit-on-error -d "$EMPTY_PG_URL" restore.dump
```

Then run the verification checklist. Delete `restore.dump` afterwards.

## Drill log

| Date | Layer | Source timestamp | Restore time | Result | Notes                                 |
| ---- | ----- | ---------------- | ------------ | ------ | ------------------------------------- |
| \_   |       |                  |              |        | _first drill pending live staging DB_ |
| <date> | Railway dump (T-714) | <timestamp_utc> | <restore_seconds>s | <ok/FAILED> | <dump_bytes>, sha256 <first 12>, counts, unbalanced=0, app_boot, login + balance sheet checked, retention windows <daily/weekly/monthly> (template row; the first real run is still owed by the owner) |
