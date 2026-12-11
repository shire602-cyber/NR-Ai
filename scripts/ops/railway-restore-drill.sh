#!/usr/bin/env bash
# Railway restore drill (T-714): dump the live database with a READ-ONLY role, restore the dump into a
# SEPARATE scratch database of the same major as production (PG_CLIENT_MAJOR, default 17), run the docs/BACKUP_RESTORE_DRILL.md checklist against the copy
# and print an evidence block (counts and totals only, never row values).
#
# Why a scratch database and not Railway's snapshot restore: a Railway snapshot restore is in place (it
# overwrites the live volume), so it is not an isolated test and must never be used as the drill.
# For the self-hosted Docker stack use scripts/ops/restore-drill.sh instead (self-hosting only).
#
# Inputs (environment variable NAMES only; this script never prints their values):
#   SOURCE_DATABASE_URL   read-only role URL of the database to dump. For Railway use the PUBLIC proxy URL
#                         (the private *.railway.internal host does not resolve outside Railway).
#   SCRATCH_DATABASE_URL  URL of an EMPTY database of the same major as the source to restore into. Must differ from the source.
# Optional:
#   PG_CLIENT_MAJOR       PostgreSQL client major (default 17). When PG_BIN is unset and
#                         /usr/lib/postgresql/$PG_CLIENT_MAJOR/bin exists, that directory is used as PG_BIN.
#   PG_BIN                directory holding pg_dump/pg_restore/psql (default: whatever is on PATH).
#   DRILL_EVIDENCE_FILE   also write the evidence block to this file.
#   DRILL_KEEP_DUMP=1     keep the dump (it holds customer data; default is to delete it on exit).
#   DRILL_BOOT_APP=1      boot the app (default `node dist/index.js`, override with DRILL_APP_CMD) against the
#                         scratch copy and require /health/ready to answer 200. The app runs under
#                         `env -i` with an allow-list only (PATH, HOME, NODE_ENV, DATABASE_URL=scratch,
#                         PORT, SESSION_SECRET, JWT_SECRET, TOKEN_ENCRYPTION_KEY[_PREVIOUS] when set,
#                         BACKGROUND_JOBS_ENABLED=false, DOTENV_CONFIG_PATH=/dev/null), so no mail,
#                         payment, AI or webhook variable of this shell reaches it. SESSION_SECRET and
#                         JWT_SECRET must therefore be in the environment of this script.
#                         DRILL_APP_PORT (default 5099) sets its port. It also gets FRONTEND_URL
#                         (http://127.0.0.1:<port>), ALLOW_LOCAL_STORAGE=true and, from DRILL_REDIS_URL
#                         (a disposable local Redis, required in production mode), REDIS_URL.
#
# Manual steps the script cannot do (record them in the drill log): one login and one balance sheet on
# the booted copy. See docs/BACKUP_RESTORE_DRILL.md.
set -euo pipefail

fail() { echo "railway-restore-drill: $*" >&2; exit 1; }

: "${SOURCE_DATABASE_URL:?set SOURCE_DATABASE_URL (read-only role URL, Railway public proxy host)}"
: "${SCRATCH_DATABASE_URL:?set SCRATCH_DATABASE_URL (empty database of the same major, not the source)}"
export PGCONNECT_TIMEOUT="${PGCONNECT_TIMEOUT:-15}"
: "${PG_CLIENT_MAJOR:=17}"
case "$PG_CLIENT_MAJOR" in ''|*[!0-9]*) fail "PG_CLIENT_MAJOR must be whole digits, the PostgreSQL major (default 17)" ;; esac

# Everything the SOURCE server or client says goes to a local file, never to the log (the repo's Actions
# logs can be public): errors can carry the host, port, role or database. On failure only the first line is
# printed, with those values scrubbed.
WORK=$(mktemp -d)
ERRF="$WORK/source.stderr"
: > "$ERRF"
APP_PID=""
SRC_UI="${SOURCE_DATABASE_URL#*://}"
SRC_USERINFO="${SRC_UI%@*}"
SRC_USER="${SRC_USERINFO%%:*}"
SRC_PASS="${SRC_USERINFO#*:}"
SRC_HOSTPORT="${SRC_UI##*@}"; SRC_HOSTPORT="${SRC_HOSTPORT%%/*}"
SRC_HOST="${SRC_HOSTPORT%%:*}"
scrub() {
  local s="$1"
  [ -z "$SRC_PASS" ] || s="${s//"$SRC_PASS"/<password>}"
  [ -z "$SRC_HOSTPORT" ] || s="${s//"$SRC_HOSTPORT"/<host>}"
  [ -z "$SRC_HOST" ] || s="${s//"$SRC_HOST"/<host>}"
  [ -z "$SRC_USER" ] || s="${s//"$SRC_USER"/<role>}"
  printf '%s' "$s"
}
cleanup() {
  local code=$?
  if [ -n "$APP_PID" ]; then kill "$APP_PID" >/dev/null 2>&1 || true; fi
  if [ "$code" -ne 0 ] && [ -s "$ERRF" ]; then
    echo "railway-restore-drill: failed (exit $code); first source-side message, scrubbed: $(scrub "$(head -n 1 "$ERRF")")" >&2
  fi
  if [ "${DRILL_KEEP_DUMP:-0}" = "1" ]; then echo "railway-restore-drill: dump kept in $WORK (customer data: delete it when done)"; else rm -rf "$WORK"; fi
}
trap cleanup EXIT

if [ -z "${PG_BIN:-}" ] && [ -d "/usr/lib/postgresql/$PG_CLIENT_MAJOR/bin" ]; then PG_BIN="/usr/lib/postgresql/$PG_CLIENT_MAJOR/bin"; fi
if [ -n "${PG_BIN:-}" ]; then PATH="$PG_BIN:$PATH"; fi
for tool in pg_dump pg_restore psql sha256sum; do
  command -v "$tool" >/dev/null || fail "$tool is not installed"
done

# host:port/db of a postgres URL, lower-cased, without credentials or query string.
url_target() {
  local u="${1#*://}"
  u="${u##*@}"
  u="${u%%\?*}"
  local hostport="${u%%/*}" db="${u#*/}"
  [ "$hostport" = "$u" ] && db=""
  case "$hostport" in *:*) ;; *) hostport="$hostport:5432" ;; esac
  printf '%s/%s' "$hostport" "$db" | tr 'A-Z' 'a-z'
}

SRC_TARGET=$(url_target "$SOURCE_DATABASE_URL")
DST_TARGET=$(url_target "$SCRATCH_DATABASE_URL")
[ "$SRC_TARGET" != "$DST_TARGET" ] || fail "SCRATCH_DATABASE_URL points at the same host and database as SOURCE_DATABASE_URL; refusing"
case "$DST_TARGET" in */) fail "SCRATCH_DATABASE_URL has no database name" ;; esac

src() { psql "$SOURCE_DATABASE_URL" -X -Atq -v ON_ERROR_STOP=1 -c "$1" 2>>"$ERRF"; }
dst() { psql "$SCRATCH_DATABASE_URL" -X -Atq -v ON_ERROR_STOP=1 -c "$1"; }

# Server and client versions: pg_dump must be at least the source major, and the scratch server must be
# at least the source major too (pg_restore into an older server is not supported).
SRC_NUM=$(src "SHOW server_version_num")
DST_NUM=$(dst "SHOW server_version_num")
SRC_MAJOR=$(( SRC_NUM / 10000 ))
DST_MAJOR=$(( DST_NUM / 10000 ))
CLIENT_MAJOR=$(pg_dump --version | sed -E 's/[^0-9]*([0-9]+).*/\1/')
[ "$CLIENT_MAJOR" -ge "$SRC_MAJOR" ] || fail "pg_dump is version $CLIENT_MAJOR but the source server is $SRC_MAJOR; install the matching client (PGDG) or set PG_BIN"
[ "$DST_MAJOR" -ge "$SRC_MAJOR" ] || fail "scratch server is version $DST_MAJOR, older than the source $SRC_MAJOR; use a scratch database of the same major"
RESTORE_MAJOR=$(pg_restore --version | sed -E 's/[^0-9]*([0-9]+).*/\1/')
[ "$RESTORE_MAJOR" -ge "$CLIENT_MAJOR" ] && [ "$RESTORE_MAJOR" -ge "$DST_MAJOR" ] ||
  fail "pg_restore is version $RESTORE_MAJOR, older than the dump (pg_dump $CLIENT_MAJOR) or the scratch server ($DST_MAJOR); install the matching client or set PG_BIN"
SRC_VERSION=$(src "SHOW server_version")

# The scratch database must be empty, so a half-used database is never mistaken for a restore result.
USER_TABLES=$(dst "SELECT count(*) FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema')")
[ "$USER_TABLES" = "0" ] || fail "scratch database is not empty ($USER_TABLES tables); create a fresh one"

DUMP="$WORK/source.dump"

# Key tables of the checklist. A table missing on an older database reports "absent", not an error.
TABLES="companies users company_users accounts journal_entries journal_lines invoices invoice_payments bills bill_payments"
count_of() { # <src|dst> <table>
  local fn="$1" t="$2" exists
  exists=$($fn "SELECT to_regclass('public.$t') IS NOT NULL")
  if [ "$exists" = "t" ]; then $fn "SELECT count(*) FROM public.$t"; else echo "absent"; fi
}
snapshot_counts() { local fn="$1" t; for t in $TABLES; do echo "$t=$(count_of "$fn" "$t")"; done; }

BEFORE=$(snapshot_counts src)

START=$(date +%s)
pg_dump -Fc --no-owner --no-privileges -f "$DUMP" "$SOURCE_DATABASE_URL" 2>>"$ERRF" || fail "pg_dump failed (the source-side message is kept out of the log)"
DUMP_SECS=$(( $(date +%s) - START ))
[ -s "$DUMP" ] || fail "dump is empty"
DUMP_BYTES=$(wc -c < "$DUMP" | tr -d ' ')
DUMP_SHA=$(sha256sum "$DUMP" | cut -d' ' -f1)
pg_restore --list "$DUMP" >/dev/null || fail "pg_restore cannot read the dump"
AFTER=$(snapshot_counts src)

START=$(date +%s)
pg_restore --no-owner --no-privileges --exit-on-error -d "$SCRATCH_DATABASE_URL" "$DUMP"
RESTORE_SECS=$(( $(date +%s) - START ))

# Compare row counts. A live source can change between the two source snapshots, so a scratch count is
# accepted when it lies between the count before and the count after the dump.
RESULT=ok
COUNT_LINES=""
for t in $TABLES; do
  b=$(echo "$BEFORE" | sed -n "s/^$t=//p")
  a=$(echo "$AFTER" | sed -n "s/^$t=//p")
  d=$(count_of dst "$t")
  verdict=match
  if [ "$d" = "absent" ] || [ "$b" = "absent" ] || [ "$a" = "absent" ]; then
    [ "$d" = "$b" ] || { verdict=MISMATCH; RESULT=FAILED; }
  else
    lo=$b; hi=$a; [ "$lo" -le "$hi" ] || { lo=$a; hi=$b; }
    if [ "$d" -lt "$lo" ] || [ "$d" -gt "$hi" ]; then verdict=MISMATCH; RESULT=FAILED
    elif [ "$lo" != "$hi" ]; then verdict="match (source moved $lo..$hi during dump)"; fi
  fi
  COUNT_LINES="$COUNT_LINES  $t: source_before=$b source_after=$a scratch=$d $verdict
"
done

# Ledger balance check, the query of docs/BACKUP_RESTORE_DRILL.md (same on origin/main and the
# integration branch when this script was written), counted: expect zero unbalanced companies.
UNBALANCED=$(dst "SELECT count(*) FROM (
    SELECT je.company_id,
           ROUND(SUM(jl.debit) * 100)::bigint  AS dr_fils,
           ROUND(SUM(jl.credit) * 100)::bigint AS cr_fils
    FROM journal_lines jl
    JOIN journal_entries je ON je.id = jl.entry_id
    GROUP BY je.company_id
    HAVING ROUND(SUM(jl.debit) * 100) <> ROUND(SUM(jl.credit) * 100)
  ) unbalanced")
[ "$UNBALANCED" = "0" ] || RESULT=FAILED

# Applied migrations: the scratch copy must carry the same ledger as the source.
mig() { # <src|dst>
  local fn="$1"
  if [ "$($fn "SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL")" = "t" ]; then
    $fn "SELECT 'count=' || count(*) || ' last_id=' || coalesce(max(id)::text, 'none') FROM drizzle.__drizzle_migrations"
  else
    echo "absent"
  fi
}
MIG_SRC=$(mig src)
MIG_DST=$(mig dst)
[ "$MIG_SRC" = "$MIG_DST" ] || RESULT=FAILED

BOOT="not requested (run with DRILL_BOOT_APP=1, or boot a staging service on the scratch URL)"
if [ "${DRILL_BOOT_APP:-0}" = "1" ]; then
  PORT_USED="${DRILL_APP_PORT:-5099}"
  APP_CMD="${DRILL_APP_CMD:-node dist/index.js}"
  if [ -z "${DRILL_APP_CMD:-}" ] && [ ! -f dist/index.js ]; then fail "DRILL_BOOT_APP=1 but dist/index.js does not exist (run npm run build, or set DRILL_APP_CMD)"; fi
  command -v curl >/dev/null || fail "curl is required for DRILL_BOOT_APP=1"
  # The app starts under `env -i` with an explicit allow-list, so no other variable of this shell (mail,
  # payment, AI, e-invoice or webhook credentials, SOURCE_DATABASE_URL) reaches it. dotenv is pointed at
  # /dev/null so a .env file cannot add them back. The real jobs switch is BACKGROUND_JOBS_ENABLED=false.
  APP_ENV=(PATH="$PATH" HOME="${HOME:-/tmp}" NODE_ENV="${NODE_ENV:-production}"
    DATABASE_URL="$SCRATCH_DATABASE_URL" PORT="$PORT_USED" BACKGROUND_JOBS_ENABLED=false
    DOTENV_CONFIG_PATH=/dev/null FRONTEND_URL="http://127.0.0.1:$PORT_USED" ALLOW_LOCAL_STORAGE=true CAPTCHA_DISABLED_ACK=true)
  # A production boot also needs Redis. Give it a disposable local one, never the production Redis.
  if [ -n "${DRILL_REDIS_URL:-}" ]; then
    APP_ENV+=("REDIS_URL=$DRILL_REDIS_URL")
  elif [ "${NODE_ENV:-production}" = "production" ]; then
    fail "DRILL_BOOT_APP=1 in production mode needs DRILL_REDIS_URL (a disposable local Redis, e.g. redis://127.0.0.1:6380)"
  fi
  for v in SESSION_SECRET JWT_SECRET TOKEN_ENCRYPTION_KEY TOKEN_ENCRYPTION_KEY_PREVIOUS; do
    if [ -n "${!v:-}" ]; then APP_ENV+=("$v=${!v}"); fi
  done
  # shellcheck disable=SC2086
  env -i "${APP_ENV[@]}" $APP_CMD >"$WORK/app.log" 2>&1 &
  APP_PID=$!
  BOOT="FAILED (no 200 from /health/ready within 90s)"
  for _ in $(seq 1 90); do
    code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT_USED/health/ready" || true)
    if [ "$code" = "200" ]; then BOOT="ok (/health/ready 200)"; break; fi
    kill -0 "$APP_PID" 2>/dev/null || { BOOT="FAILED (app exited; last log lines follow)"; tail -n 5 "$WORK/app.log" >&2 || true; break; }
    sleep 1
  done
  case "$BOOT" in FAILED*) RESULT=FAILED ;; esac
fi

EVIDENCE=$(cat <<EOF
=== Railway restore drill evidence ===
timestamp_utc:   $(date -u +%FT%TZ)
source_server:   PostgreSQL $SRC_VERSION (major $SRC_MAJOR); scratch major $DST_MAJOR; pg_dump major $CLIENT_MAJOR
dump_bytes:      $DUMP_BYTES
dump_sha256:     $DUMP_SHA
dump_seconds:    $DUMP_SECS
restore_seconds: $RESTORE_SECS
row_counts (key tables, counts only):
$COUNT_LINES  unbalanced_companies (BACKUP_RESTORE_DRILL.md balance query): $UNBALANCED (expect 0)
migrations_source:  $MIG_SRC
migrations_scratch: $MIG_DST
app_boot:        $BOOT
manual_remaining: one login and one balance sheet on the booted copy (record in the drill log)
result:          $RESULT
=== end evidence ===
EOF
)
echo "$EVIDENCE"
if [ -n "${DRILL_EVIDENCE_FILE:-}" ]; then
  echo "$EVIDENCE" > "$DRILL_EVIDENCE_FILE"
fi
[ "$RESULT" = "ok" ] || exit 1
