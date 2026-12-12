#!/usr/bin/env bash
# Run commands side by side and fail if any of them fails; every one always finishes.
# Usage: run-parallel.sh "name=command" "name=command" ...
set -u

[ "$#" -gt 0 ] || { echo "run-parallel: no commands given" >&2; exit 2; }
for arg in "$@"; do
  case "$arg" in ?*=?*) ;; *) echo "run-parallel: expected name=command, got: $arg" >&2; exit 2 ;; esac
done

names=()
pids=()
for arg in "$@"; do
  name="${arg%%=*}"
  # The prefix keeps the interleaved live output readable.
  ( set -o pipefail; bash -c "${arg#*=}" 2>&1 | sed -u "s/^/[$name] /" ) &
  names+=("$name")
  pids+=("$!")
done

failed=0
results=()
for i in "${!pids[@]}"; do
  status=0
  wait "${pids[$i]}" || status=$?
  results+=("${names[$i]}: exit $status")
  [ "$status" -eq 0 ] || failed=1
done
printf 'run-parallel: %s\n' "${results[@]}"
exit "$failed"
