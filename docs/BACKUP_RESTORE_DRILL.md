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

**2. Scratch database.** An empty PostgreSQL 16 database that is **not** the live
one: for example a throwaway second Postgres service in the same Railway project
and region (delete it afterwards), or a local PG16. Customer data is restored
into it, so keep it inside the UAE-resident footprint and delete it, and the dump
(the script removes it on exit unless `DRILL_KEEP_DUMP=1`), when the drill is done.
**The machine that runs the drill holds plaintext customer data** (the dump and
the scratch copy): it needs an encrypted disk, a UAE footprint and a person who
deletes the dump and the scratch database afterwards. The script keeps the source
server's own error messages in a local file and prints only a scrubbed first
line, because Actions and terminal logs can be shared.

**3. Run.** From a machine with the PostgreSQL 16 client tools (`pg_dump`,
`pg_restore`, `psql`; a PG16 `pg_dump` is needed for a PG16 server):

```
SOURCE_DATABASE_URL='<read-only role public URL>' \
SCRATCH_DATABASE_URL='<scratch PG16 URL>' \
DRILL_EVIDENCE_FILE=drill-evidence.txt \
bash scripts/ops/railway-restore-drill.sh
```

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
size, prunes objects older than 30 days, and refuses unless `BACKUP_REGION=uae`
(the workflow sets it; the bucket must really be in the UAE). On failure the
workflow opens or updates a GitHub issue titled `NIGHTLY BACKUP FAILED` (label
`backup-failure`) and closes it after the next good run. `backup-rehearsal.yml`
runs the same script into a local directory with a throwaway age key, then
decrypts, verifies the checksum and restores it (the "one restore of such a dump").

**What the owner sets** (repository Settings, Secrets and variables, Actions;
names only here, never paste values into issues, chat or commits):

| Kind     | Name                          | What                                                                                       |
| -------- | ----------------------------- | ------------------------------------------------------------------------------------------ |
| Secret   | `BACKUP_DATABASE_URL`         | read-only role URL, Railway public proxy host                                              |
| Secret   | `BACKUP_AGE_RECIPIENT`        | age PUBLIC recipient (`age1...`), never the identity                                       |
| Secret   | `BACKUP_S3_ENDPOINT`          | S3 endpoint URL of the UAE-region provider                                                 |
| Secret   | `BACKUP_S3_BUCKET`            | bucket name (UAE region)                                                                   |
| Secret   | `BACKUP_S3_REGION`            | the provider's region id for that bucket                                                   |
| Secret   | `BACKUP_S3_ACCESS_KEY_ID`     | key id of an identity limited to this bucket (put, get, list under `muhasib/db/`; delete is optional, see Retention) |
| Secret   | `BACKUP_S3_SECRET_ACCESS_KEY` | its secret                                                                                 |
| Variable | `BACKUP_ENABLED`              | `true` turns the schedule on; unset, the scheduled run is skipped                          |

**Age key custody.** Generate the key pair on an offline machine
(`age-keygen -o muhasib-backup.key`; the public recipient is printed). The
identity file stays offline in the owner's vault (print or hardware token, with a
second sealed copy); only the public `age1...` recipient goes into GitHub. A
backup nobody can decrypt is worthless, so test the identity with the restore
below before relying on it, and never store the identity in GitHub, Railway or the
bucket.

**Retention.** Set a bucket lifecycle rule that expires objects under
`muhasib/db/` after 30 days: it is the primary control. The script's own prune
(30 days, `BACKUP_RETENTION_DAYS`) is the backstop. Record the rule in the drill
log. Also turn on **bucket versioning or object lock**, or give the workflow's
access key no delete right: a leaked key must not be able to wipe the backups. If
the key cannot delete, the script's own prune is skipped with a `::warning::`
(expected, the run still succeeds) and the lifecycle rule is the retention.

**Restore from the bucket** (on a machine with `age`, the PG16 client and the
identity file):

```
aws s3 cp --endpoint-url "$ENDPOINT" "s3://$BUCKET/muhasib/db/<ts>.dump.age" .
aws s3 cp --endpoint-url "$ENDPOINT" "s3://$BUCKET/muhasib/db/<ts>.dump.age.sha256" .
sha256sum -c <ts>.dump.age.sha256
age -d -i muhasib-backup.key -o restore.dump <ts>.dump.age
pg_restore --no-owner --no-privileges --exit-on-error -d "$EMPTY_PG16_URL" restore.dump
```

Then run the verification checklist. Delete `restore.dump` afterwards.

**Open decision for the owner.** The dump is produced on a GitHub-hosted runner
(outside the UAE) and piped straight into `age` (no plaintext on disk), so
customer data transits that runner in memory. If that is not acceptable under the
residency rule, run the same script from a Railway cron service or a self-hosted
runner inside the UAE; the script and its inputs do not change.

## Drill log

| Date | Layer | Source timestamp | Restore time | Result | Notes                                 |
| ---- | ----- | ---------------- | ------------ | ------ | ------------------------------------- |
| \_   |       |                  |              |        | _first drill pending live staging DB_ |
| <date> | Railway dump (T-714) | <timestamp_utc> | <restore_seconds>s | <ok/FAILED> | <dump_bytes>, sha256 <first 12>, counts, unbalanced=0, app_boot, login + balance sheet checked, retention windows <daily/weekly/monthly> (template row; the first real run is still owed by the owner) |
