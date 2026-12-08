#!/usr/bin/env bash
# Nightly encrypted off-Railway database dump (T-715). Same pattern as scripts/ops/backup.sh (age,
# checksum, UAE-region residency guard, retention) for a database that has no Docker host: pg_dump -Fc over
# the network, encrypt to an age RECIPIENT (public key; the private identity stays offline), checksum, upload
# to a UAE-region S3-compatible bucket, then prune dumps older than the retention window.
#
# Inputs (environment variable NAMES only; values are never printed):
#   SOURCE_DATABASE_URL     read-only role URL (Railway PUBLIC proxy host). In GitHub Actions this is the
#                           secret BACKUP_DATABASE_URL mapped to this name.
#   BACKUP_AGE_RECIPIENT    age public recipient (age1...). The private identity is never given to this job.
#   BACKUP_REGION           must be "uae" (residency guard; customer data may not leave the UAE).
# Target, one of:
#   BACKUP_S3_BUCKET + BACKUP_S3_ENDPOINT   (aws CLI; credentials come from AWS_ACCESS_KEY_ID /
#                                            AWS_SECRET_ACCESS_KEY / AWS_DEFAULT_REGION in the environment)
#   BACKUP_LOCAL_TARGET=<dir>  or  --local-dir <dir>   a directory standing in for the bucket (rehearsal,
#                                            or a mounted volume). Residency still has to be declared.
# Optional:
#   BACKUP_PREFIX           object prefix (default muhasib/db)
#   BACKUP_RETENTION_DAYS   prune window (default 30). A bucket lifecycle rule on the same prefix is the
#                           primary retention control; this prune is the backstop.
#   PG_CLIENT_MAJOR         PostgreSQL client major version (default 16). pg_dump refuses a server newer than
#                           itself, so raise this (workflows: repository variable PG_CLIENT_MAJOR) when the
#                           source database moves to a newer major version.
#   PG_BIN                  directory with pg_dump (default /usr/lib/postgresql/$PG_CLIENT_MAJOR/bin when
#                           present, else PATH)
#   BACKUP_OUTPUT_FILE      write "key=<object key>" and "sha256=<hash>" lines here (workflow outputs)
set -euo pipefail

fail() { echo "railway-backup: $*" >&2; exit 1; }

LOCAL_TARGET="${BACKUP_LOCAL_TARGET:-}"
while [ $# -gt 0 ]; do
  case "$1" in
    --local-dir) [ $# -ge 2 ] || fail "--local-dir needs a directory"; LOCAL_TARGET="$2"; shift 2 ;;
    *) fail "unknown argument: $1" ;;
  esac
done

: "${SOURCE_DATABASE_URL:?set SOURCE_DATABASE_URL (read-only role URL)}"
: "${BACKUP_AGE_RECIPIENT:?set BACKUP_AGE_RECIPIENT (age public recipient)}"
: "${BACKUP_PREFIX:=muhasib/db}"
: "${BACKUP_RETENTION_DAYS:=30}"
export PGCONNECT_TIMEOUT="${PGCONNECT_TIMEOUT:-15}"
: "${PG_CLIENT_MAJOR:=16}"
case "$PG_CLIENT_MAJOR" in ''|*[!0-9]*) fail "PG_CLIENT_MAJOR must be a whole number (the PostgreSQL client major version, default 16)" ;; esac
if [ -z "${PG_BIN:-}" ] && [ -d "/usr/lib/postgresql/$PG_CLIENT_MAJOR/bin" ]; then PG_BIN="/usr/lib/postgresql/$PG_CLIENT_MAJOR/bin"; fi
if [ -n "${PG_BIN:-}" ]; then PATH="$PG_BIN:$PATH"; fi

# Data residency guard: an undeclared or non-UAE region is a hard failure.
[ "${BACKUP_REGION:-}" = "uae" ] || fail "BACKUP_REGION must be 'uae'; customer data may not leave the UAE"
case "$BACKUP_AGE_RECIPIENT" in age1*) ;; *) fail "BACKUP_AGE_RECIPIENT must be an age public recipient (age1...); never a private identity" ;; esac
case "$BACKUP_RETENTION_DAYS" in ''|*[!0-9]*) fail "BACKUP_RETENTION_DAYS must be a whole number of days" ;; esac
for tool in pg_dump psql age sha256sum; do command -v "$tool" >/dev/null || fail "$tool is not installed"; done

if [ -n "$LOCAL_TARGET" ]; then
  MODE=local
  mkdir -p "$LOCAL_TARGET/$BACKUP_PREFIX"
else
  MODE=s3
  : "${BACKUP_S3_BUCKET:?set BACKUP_S3_BUCKET (UAE-region bucket) or use --local-dir}"
  : "${BACKUP_S3_ENDPOINT:?set BACKUP_S3_ENDPOINT}"
  command -v aws >/dev/null || fail "aws CLI is not installed"
fi

TS=$(date -u +%Y%m%dT%H%M%SZ)
KEY="$BACKUP_PREFIX/$TS.dump.age"
SUM_KEY="$KEY.sha256"
WORK=$(mktemp -d)
OUT="$WORK/$TS.dump.age"
# The source server's messages go to a local file, never the log (Actions logs can be public): they can
# carry the host, port, role or database. On failure only the first line is printed, scrubbed.
ERRF="$WORK/source.stderr"
: > "$ERRF"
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
on_exit() {
  local code=$?
  if [ "$code" -ne 0 ] && [ -s "$ERRF" ]; then
    echo "railway-backup: failed (exit $code); first source-side message, scrubbed: $(scrub "$(head -n 1 "$ERRF")")" >&2
  fi
  rm -rf "$WORK"
}
trap on_exit EXIT

# Pre-flight: pg_dump refuses to dump a server newer than itself. Compare majors first so the failure names
# the setting to change. The server's own messages go to ERRF (scrubbed on exit), never straight to the log.
CLIENT_VERSION=$(pg_dump --version | head -n 1)
CLIENT_MAJOR=$(printf '%s' "$CLIENT_VERSION" | sed -n 's/^[^0-9]*\([0-9][0-9]*\).*$/\1/p')
[ -n "$CLIENT_MAJOR" ] || fail "could not read the pg_dump version"
SERVER_NUM=$(psql "$SOURCE_DATABASE_URL" -Atq -c "SHOW server_version_num" 2>>"$ERRF") || fail "could not read the source server version (the source-side message is kept out of the log)"
case "$SERVER_NUM" in ''|*[!0-9]*) fail "unexpected server_version_num from the source database" ;; esac
SERVER_MAJOR=$(( SERVER_NUM / 10000 ))
if [ "$SERVER_MAJOR" -gt "$CLIENT_MAJOR" ]; then
  fail "source database is PostgreSQL $SERVER_MAJOR but pg_dump is $CLIENT_MAJOR; set the repository variable PG_CLIENT_MAJOR (script env PG_CLIENT_MAJOR) to $SERVER_MAJOR or higher"
fi
echo "railway-backup: preflight ok (pg_dump $CLIENT_MAJOR, server $SERVER_MAJOR)"

START=$(date +%s)
pg_dump -Fc --no-owner --no-privileges "$SOURCE_DATABASE_URL" 2>>"$ERRF" | age -r "$BACKUP_AGE_RECIPIENT" -o "$OUT.tmp" || fail "pg_dump or age failed (the source-side message is kept out of the log)"
mv "$OUT.tmp" "$OUT"
[ -s "$OUT" ] || fail "encrypted dump is empty"
BYTES=$(wc -c < "$OUT" | tr -d ' ')
SHA=$(sha256sum "$OUT" | cut -d' ' -f1)
echo "$SHA  $TS.dump.age" > "$OUT.sha256"

if [ "$MODE" = "local" ]; then
  cp "$OUT" "$LOCAL_TARGET/$KEY"
  cp "$OUT.sha256" "$LOCAL_TARGET/$SUM_KEY"
  [ "$(sha256sum "$LOCAL_TARGET/$KEY" | cut -d' ' -f1)" = "$SHA" ] || fail "stored copy does not match the checksum"
  DEST="local:$LOCAL_TARGET/$KEY"
  find "$LOCAL_TARGET/$BACKUP_PREFIX" -type f \( -name '*.dump.age' -o -name '*.dump.age.sha256' \) -mtime +"$BACKUP_RETENTION_DAYS" -delete
else
  aws s3 cp --only-show-errors --endpoint-url "$BACKUP_S3_ENDPOINT" "$OUT" "s3://$BACKUP_S3_BUCKET/$KEY"
  aws s3 cp --only-show-errors --endpoint-url "$BACKUP_S3_ENDPOINT" "$OUT.sha256" "s3://$BACKUP_S3_BUCKET/$SUM_KEY"
  REMOTE_BYTES=$(aws s3api head-object --endpoint-url "$BACKUP_S3_ENDPOINT" --bucket "$BACKUP_S3_BUCKET" --key "$KEY" --query ContentLength --output text)
  [ "$REMOTE_BYTES" = "$BYTES" ] || fail "uploaded object size $REMOTE_BYTES differs from local $BYTES"
  DEST="s3://$BACKUP_S3_BUCKET/$KEY"
  CUTOFF=$(date -u -d "$BACKUP_RETENTION_DAYS days ago" +%Y-%m-%dT%H:%M:%SZ)
  # The backup above already succeeded: a failed prune (list or delete, e.g. a key without delete rights)
  # is a warning, never a failure. The bucket lifecycle rule is the primary retention.
  if OLD=$(aws s3api list-objects-v2 --endpoint-url "$BACKUP_S3_ENDPOINT" --bucket "$BACKUP_S3_BUCKET" --prefix "$BACKUP_PREFIX/" \
    --query "Contents[?LastModified<='$CUTOFF'].Key" --output text 2>/dev/null); then
    for old in $OLD; do
      case "$old" in
        "$BACKUP_PREFIX"/*.dump.age|"$BACKUP_PREFIX"/*.dump.age.sha256)
          aws s3 rm --only-show-errors --endpoint-url "$BACKUP_S3_ENDPOINT" "s3://$BACKUP_S3_BUCKET/$old" >/dev/null 2>&1 \
            || echo "::warning::railway-backup: could not delete an old backup object (key without delete rights?); rely on the bucket lifecycle rule" ;;
      esac
    done
  else
    echo "::warning::railway-backup: could not list old backups to prune; rely on the bucket lifecycle rule"
  fi
fi

echo "railway-backup: ok ts=$TS seconds=$(( $(date +%s) - START )) bytes=$BYTES sha256=$SHA dest=$DEST retention_days=$BACKUP_RETENTION_DAYS"
if [ -n "${BACKUP_OUTPUT_FILE:-}" ]; then
  { echo "key=$KEY"; echo "sha256=$SHA"; } > "$BACKUP_OUTPUT_FILE"
fi
