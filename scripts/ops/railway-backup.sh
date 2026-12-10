#!/usr/bin/env bash
# Nightly encrypted off-Railway database dump (T-715). Same pattern as scripts/ops/backup.sh (age,
# checksum, region declaration, retention) for a database that has no Docker host: pg_dump -Fc over
# the network, encrypt to an age RECIPIENT (public key; the private identity stays offline), checksum, upload
# to an S3-compatible bucket, then prune dumps older than the retention window.
#
# Where the backup may be stored is declared with BACKUP_REGION, one of two values:
#   "uae"  the bucket is in the UAE (self-hosted installs keep this rule; scripts/ops/backup.sh is separate).
#   "r2"   Cloudflare R2 (the Railway kit, owner decision 2026-12-10: the dump is encrypted in memory on a
#          GitHub-hosted runner and stored in R2, both outside the UAE). In s3 mode the endpoint must be
#          https://<account id>.r2.cloudflarestorage.com (or <account id>.eu.r2.cloudflarestorage.com), so
#          a bucket on another provider cannot be declared as r2 by mistake. Local-dir mode has no endpoint rule.
# Any other value, or unset, is a hard failure. The guard checks the declaration only; it does not verify
# where the bucket physically is.
#
# Inputs (environment variable NAMES only; values are never printed):
#   SOURCE_DATABASE_URL     read-only role URL (Railway PUBLIC proxy host). In GitHub Actions this is the
#                           secret BACKUP_DATABASE_URL mapped to this name.
#   BACKUP_AGE_RECIPIENT    age public recipient (age1...). The private identity is never given to this job.
#   BACKUP_REGION           "uae" or "r2" (see above).
# Target, one of:
#   BACKUP_S3_BUCKET + BACKUP_S3_ENDPOINT   (aws CLI; credentials come from AWS_ACCESS_KEY_ID /
#                                            AWS_SECRET_ACCESS_KEY / AWS_DEFAULT_REGION in the environment)
#   BACKUP_LOCAL_TARGET=<dir>  or  --local-dir <dir>   a directory standing in for the bucket (rehearsal,
#                                            or a mounted volume). The region declaration still has to be set.
# Optional:
#   BACKUP_PREFIX           object prefix (default muhasib/db)
#   BACKUP_RETENTION_DAYS   prune window (default 30; the Railway workflow sets 14). This prune is the normal
#                           retention control. A bucket lifecycle expiry on the same prefix (30 days in R2) is
#                           the backstop, for when the job stops running.
#   BACKUP_MAX_TOTAL_BYTES  optional size cap (whole number of bytes; unset = no cap). Counts EVERY object in
#                           the target, not just the prefix. Before upload, if the existing objects plus the new
#                           dump and its checksum would exceed the cap, the oldest backup pairs under the prefix
#                           are deleted first, never the newest 7 dumps. If that cannot make it fit, the run fails
#                           before deleting or uploading anything. A failed listing or delete is also a failure.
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

# Storage declaration guard: only the two declared values are accepted; unset or anything else is a hard failure.
case "${BACKUP_REGION:-}" in
  uae|r2) ;;
  *) fail "BACKUP_REGION must be exactly 'uae' (UAE bucket) or 'r2' (Cloudflare R2); unset or any other value is refused" ;;
esac
case "$BACKUP_AGE_RECIPIENT" in age1*) ;; *) fail "BACKUP_AGE_RECIPIENT must be an age public recipient (age1...); never a private identity" ;; esac
case "$BACKUP_RETENTION_DAYS" in ''|*[!0-9]*) fail "BACKUP_RETENTION_DAYS must be a whole number of days" ;; esac
CAP_ENFORCE=0
if [ -n "${BACKUP_MAX_TOTAL_BYTES+x}" ]; then
  case "$BACKUP_MAX_TOTAL_BYTES" in ''|*[!0-9]*) fail "BACKUP_MAX_TOTAL_BYTES must be a whole number of bytes (leave it unset for no cap)" ;; esac
  CAP_ENFORCE=1
fi
for tool in pg_dump psql age sha256sum; do command -v "$tool" >/dev/null || fail "$tool is not installed"; done

if [ -n "$LOCAL_TARGET" ]; then
  MODE=local
  mkdir -p "$LOCAL_TARGET/$BACKUP_PREFIX"
else
  MODE=s3
  : "${BACKUP_S3_BUCKET:?set BACKUP_S3_BUCKET (the bucket name) or use --local-dir}"
  : "${BACKUP_S3_ENDPOINT:?set BACKUP_S3_ENDPOINT}"
  command -v aws >/dev/null || fail "aws CLI is not installed"
  # r2 must point at Cloudflare R2 itself. Checked before any network call or upload. The endpoint value is
  # never printed. Accepted: https://<account>.r2.cloudflarestorage.com or https://<account>.eu.r2.cloudflarestorage.com,
  # with an optional path only (no userinfo, port, query or fragment); anything else, lookalikes included, is refused.
  if [ "$BACKUP_REGION" = "r2" ]; then
    r2_ok=0
    if [[ "$BACKUP_S3_ENDPOINT" =~ ^https://[a-z0-9]+(\.eu)?\.r2\.cloudflarestorage\.com(/[A-Za-z0-9._~/-]*)?$ ]]; then r2_ok=1; fi
    [ "$r2_ok" = "1" ] || fail "BACKUP_REGION=r2 requires BACKUP_S3_ENDPOINT to be https://<account id>.r2.cloudflarestorage.com (or .eu.r2.cloudflarestorage.com); the value was refused and not printed"
  fi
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

# Size cap. The inventory lists the whole target (aws s3api list-objects-v2 pages through all results on its
# own, and the query is applied to the combined output); a failed listing is a hard failure. Only objects named
# <prefix>/<UTC timestamp>.dump.age and their .sha256 are ever deleted, and the newest 7 dumps never are.
# Timestamps are fixed-width, so lexical order is time order.
INV="$WORK/inventory.txt"
list_target() {
  if [ "$MODE" = "local" ]; then
    find "$LOCAL_TARGET" -type f -printf '%P\t%s\n'
  else
    local out
    out=$(aws s3api list-objects-v2 --endpoint-url "$BACKUP_S3_ENDPOINT" --bucket "$BACKUP_S3_BUCKET" \
      --query 'Contents[].[Key,Size]' --output text) || return 1
    if [ "$out" != "None" ] && [ -n "$out" ]; then printf '%s\n' "$out"; fi
  fi
}
size_of() { awk -F'\t' -v k="$1" 'BEGIN { s = 0 } $1 == k { s = $2 } END { print s }' "$INV"; }
enforce_cap() {
  local new_total total reclaim ts k size
  new_total=$(( BYTES + $(wc -c < "$OUT.sha256" | tr -d ' ') ))
  list_target > "$INV" || fail "could not list the target for BACKUP_MAX_TOTAL_BYTES; nothing was uploaded"
  total=0
  while IFS=$'\t' read -r k size; do total=$(( total + size )); done < "$INV"
  # Dump timestamps under the prefix, newest first; the newest 7 are protected.
  : > "$WORK/stamps.txt"
  while IFS=$'\t' read -r k size; do
    case "$k" in "$BACKUP_PREFIX"/*) ;; *) continue ;; esac
    local rest="${k#"$BACKUP_PREFIX"/}"
    if [[ "$rest" =~ ^([0-9]{8}T[0-9]{6}Z)\.dump\.age$ ]]; then printf '%s\n' "${BASH_REMATCH[1]}" >> "$WORK/stamps.txt"; fi
  done < "$INV"
  sort -ru "$WORK/stamps.txt" -o "$WORK/stamps.txt"
  tail -n +8 "$WORK/stamps.txt" | sort -o "$WORK/deletable.txt"
  reclaim=0
  while read -r ts; do
    reclaim=$(( reclaim + $(size_of "$BACKUP_PREFIX/$ts.dump.age") + $(size_of "$BACKUP_PREFIX/$ts.dump.age.sha256") ))
  done < "$WORK/deletable.txt"
  # Feasibility first: if even deleting every deletable pair cannot fit, delete nothing and upload nothing.
  if [ $(( total - reclaim + new_total )) -gt "$BACKUP_MAX_TOTAL_BYTES" ]; then
    fail "BACKUP_MAX_TOTAL_BYTES cap reached: the target holds $total bytes, the new backup needs $new_total, and pruning the oldest backups (the newest 7 are kept) frees only $reclaim bytes. Nothing was deleted or uploaded; existing backups are kept. Move the backups to another store or raise the cap."
  fi
  while read -r ts; do
    [ $(( total + new_total )) -gt "$BACKUP_MAX_TOTAL_BYTES" ] || break
    for k in "$BACKUP_PREFIX/$ts.dump.age" "$BACKUP_PREFIX/$ts.dump.age.sha256"; do
      size=$(size_of "$k")
      if [ "$MODE" = "local" ]; then
        rm -f "$LOCAL_TARGET/$k" || fail "could not delete an old backup to make room under the cap; nothing was uploaded"
      else
        aws s3 rm --only-show-errors --endpoint-url "$BACKUP_S3_ENDPOINT" "s3://$BACKUP_S3_BUCKET/$k" >/dev/null 2>&1 \
          || fail "could not delete an old backup to make room under the cap (check the key's delete right); nothing was uploaded"
      fi
      total=$(( total - size ))
    done
    echo "railway-backup: size cap: deleted the oldest backup pair $ts to make room"
  done < "$WORK/deletable.txt"
  echo "railway-backup: size cap ok: target_bytes_before_upload=$total new_bytes=$new_total cap=$BACKUP_MAX_TOTAL_BYTES"
}
if [ "$CAP_ENFORCE" = "1" ]; then enforce_cap; fi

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
  # is a warning, never a failure. The bucket lifecycle expiry is the backstop retention.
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
