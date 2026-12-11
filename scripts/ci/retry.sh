#!/usr/bin/env bash
# Run a command, retrying it if it fails. For package installs only: never wrap a test in this.
# Usage: retry.sh command [args...]     RETRY_ATTEMPTS (3), RETRY_DELAY seconds (15)
set -u

[ "$#" -gt 0 ] || { echo "retry: no command given" >&2; exit 2; }
attempts="${RETRY_ATTEMPTS:-3}"
for ((i = 1; ; i++)); do
  status=0
  "$@" || status=$?
  [ "$status" -ne 0 ] || exit 0
  [ "$i" -lt "$attempts" ] || { echo "retry: failed $i times, last exit $status: $*" >&2; exit "$status"; }
  echo "::warning::retry: attempt $i exited $status, trying again: $*"
  sleep "${RETRY_DELAY:-15}"
done
