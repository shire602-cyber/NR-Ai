# Uptime watchdog

`.github/workflows/uptime-watchdog.yml` runs every 5 minutes (and on demand) and calls
`scripts/ops/uptime-check.mjs`. GitHub only runs schedules from the default branch, so it is live
once the workflow is on `main`.

## What it checks

- `GET <PROD_URL>/health/ready` returns 200 and `GET <PROD_URL>/api/version` returns JSON with
  `status: "ok"`. 20 s timeout, 2 retries 30 s apart. `PROD_URL` is a repository variable
  (default `https://nr-ai-production.up.railway.app`).
- A response carrying `x-railway-fallback` means Railway's edge has no service attached
  ("Application not found"); the reason is reported as `railway-no-service`.
- Optional: set repository variable `STAGING_URL` to also check staging. Staging failures are
  logged only; they never fail the run or open an issue.
- Only the status line and `x-railway-*` headers are read. No secrets are used.

## How alerts arrive

- The run exits non-zero, so GitHub sends its failed-workflow email and mobile notification.
- A GitHub issue titled `PRODUCTION DOWN` (label `outage`) is opened, or commented on if one is
  already open. On recovery it gets "Recovered at <time>, commit <sha>" and is closed.
- Owner: enable GitHub mobile notifications for Actions and for issues on this repository.

## Limits

This complements, and does not replace, an external pager (UptimeRobot or Better Stack) and Railway
usage and billing alerts. GitHub schedules can be delayed or skipped under load and cannot detect a
GitHub outage.
