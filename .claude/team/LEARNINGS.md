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

- 2026-11-29: Branch flow: feature PRs merge into the integration branch `claude/eloquent-maxwell-kjxxjc`;
  release PRs (like #285) merge it into `main`, and `main` deploys to Railway. Branch from, read and
  target `origin/claude/eloquent-maxwell-kjxxjc`, never the owner's local checkout (500+ commits behind).
- 2026-11-29: PRs merge with merge commits (`gh pr merge --merge`). CI checks: Typecheck/Lint/Unit/
  Audit/Build/Bundle, DB harness, Browser E2E crawl, Boot gate, Self-hosting gate, GitGuardian.
- 2026-11-29: In Git Bash, `git show <ref>:.github/...` fails on path conversion; use
  `git grep -n <pat> <ref> -- .github/workflows/ci.yml` or read the file in a worktree.

## Tests

## Ledger and tax

- 2026-11-29: The bad-debt `recovery_in_ledger` SQL is duplicated in `server/tax/vat-engine.ts` and
  `server/tax/vat-adjustments.service.ts`; change both or the relief screen and VAT 201 disagree.
- 2026-11-29: `docs/release/RELEASE-REGISTER-2026-11-25.md` is the best index of open tax and
  e-invoice items (S04, O01, F07...); read it before auditing.

## Reporting

- 2026-11-29: `docs/audit/report-quality-review-2026-06-19.md` lists known report gaps, but many
  are fixed; verify each against the code before ticketing.

## AI

- 2026-11-29: PR #264's 13k added lines are mostly the receipt corpus JSON; review
  `shared/receipt-tender.ts` and the parser diff, not the fixture.

## Frontend and i18n

## Platform and migrations

## Briefing (how to write tickets that come back right the first time)

- 2026-11-29: Round 1 wasted 6 of 12 tickets on bugs already fixed: the codex audit PRs (#80-#88)
  and the launch/phase PRs were "failing" when written but fixed later (e.g. commit fbcb9e3c fixed
  tax-point, partial exemption, bad-debt recovery and foreign A/R with the same test names). A PM
  must grep the base for the fix and a test of the same scenario before ticketing; a builder must
  prove the bug on the base before coding.
- 2026-11-29: Check which endpoint a UI screen really calls before trusting a server-side flag
  reaches it (the Reports Ledger tab reads `/journal`, capped at 1000 entries via `X-Next-Cursor`,
  not `reports/general-ledger`).
- 2026-11-29: Before adopting an old PR, check its `baseRefName` and whether the base already has
  its test file names; four "open" PRs had merged under other numbers.
- 2026-11-29: An e2e script with no package.json or CI reference is not a gate; check ci.yml.
