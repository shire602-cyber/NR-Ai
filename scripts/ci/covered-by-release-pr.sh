#!/usr/bin/env bash
# Prints "true" if CI is already testing this exact commit for a pull request into main, else "false".
# Any doubt (no such run yet, an API error) is "false", so the caller runs the full tests itself.
# Needs GH_TOKEN, GITHUB_REPOSITORY and GITHUB_SHA. COVER_ATTEMPTS (9), COVER_DELAY seconds (10).
set -u

attempts="${COVER_ATTEMPTS:-9}"
for ((i = 1; i <= attempts; i++)); do
  # A cancelled run was replaced by a newer commit's run or stopped by hand; it proves nothing here.
  count=$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/ci.yml/runs?event=pull_request&head_sha=$GITHUB_SHA" \
    --jq '[.workflow_runs[] | select(.conclusion != "cancelled" and .conclusion != "skipped" and .status != "action_required" and .conclusion != "action_required") | select(any(.pull_requests[]; .base.ref == "main"))] | length') || count=0
  if [[ "$count" =~ ^[1-9][0-9]*$ ]]; then echo true; exit 0; fi
  [ "$i" -eq "$attempts" ] || sleep "${COVER_DELAY:-10}"
done
echo false
