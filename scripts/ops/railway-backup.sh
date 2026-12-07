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
#   PG_BIN                  directory with pg_dump (default PATH)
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
if [ -n "${PG_BIN:-}" ]; then PATH="$PG_BIN:$PATH"; fi

# Data residency guard: an undeclared or non-UAE region is a hard failure.
[ "${BACKUP_REGION:-}" = "uae" ] || fail "BACKUP_REGION must be 'uae'; customer data may not leave the UAE"
case "$BACKUP_AGE_RECIPIENT" in age1*) ;; *) fail "BACKUP_AGE_RECIPIENT must be an age public recipient (age1...); never a private identity" ;; esac
case "$BACKUP_RETENTION_DAYS" in ''|*[!0-9]*) fail "BACKUP_RETENTION_DAYS must be a whole number of days" ;; esac
for tool in pg_dump age sha256sum; do command -v "$tool" >/dev/null || fail "$tool is not installed"; done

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
trap 'rm -rf "$WORK"' EXIT
OUT="$WORK/$TS.dump.age"

START=$(date +%s)
pg_dump -Fc --no-owner --no-privileges "$SOURCE_DATABASE_URL" | age -r "$BACKUP_AGE_RECIPIENT" -o "$OUT.tmp"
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
  OLD=$(aws s3api list-objects-v2 --endpoint-url "$BACKUP_S3_ENDPOINT" --bucket "$BACKUP_S3_BUCKET" --prefix "$BACKUP_PREFIX/" \
    --query "Contents[?LastModified<='$CUTOFF'].Key" --output text 2>/dev/null || true)
  for old in $OLD; do
    case "$old" in
      "$BACKUP_PREFIX"/*.dump.age|"$BACKUP_PREFIX"/*.dump.age.sha256) aws s3 rm --only-show-errors --endpoint-url "$BACKUP_S3_ENDPOINT" "s3://$BACKUP_S3_BUCKET/$old" ;;
    esac
  done
fi

echo "railway-backup: ok ts=$TS seconds=$(( $(date +%s) - START )) bytes=$BYTES sha256=$SHA dest=$DEST retention_days=$BACKUP_RETENTION_DAYS"
if [ -n "${BACKUP_OUTPUT_FILE:-}" ]; then
  { echo "key=$KEY"; echo "sha256=$SHA"; } > "$BACKUP_OUTPUT_FILE"
fi
