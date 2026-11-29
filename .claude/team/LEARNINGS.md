# Team learnings

What the agent team has learned about working on this repo. Every agent reads this before it starts;
only the chief of staff edits it, from the `Lessons:` lines in agent reports. One line per lesson,
dated, under 150 lines in total. AGENTS.md stays the source of truth for rules; this file holds the
practical, non-obvious things that rules don't say.

## Build and checks

- 2026-11-29: `npm run check` needs ~6 GB of heap (it sets `--max-old-space-size=6144`); don't run
  several in parallel worktrees on a small machine.
- 2026-11-29: Format only the files you changed (`npx prettier --write <files>`); the repo-wide
  baseline is not clean.

- 2026-11-29: The owner's checkout `C:/Users/arahm/Projects/NR-Ai` is far behind `origin/main`
  (541 commits on this date). Always branch from and read `origin/main`, never the local checkout.
- 2026-11-29: PRs merge with merge commits (`gh pr merge --merge`), and `main` deploys to Railway,
  so every merge is a production deploy. CI checks: Typecheck/Lint/Unit/Audit/Build/Bundle, DB
  harness, Browser E2E crawl, Boot gate, Self-hosting gate, GitGuardian.

## Tests

## Ledger and tax

## Reporting

## Frontend and i18n

## Platform and migrations

## Briefing (how to write tickets that come back right the first time)
