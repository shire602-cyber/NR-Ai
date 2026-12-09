# Second computer (PC2): lane rules

Owner decision, 2026-12-09: a second computer runs agents in parallel to speed up the declutter
work. PC1 (the first computer) stays the only merger and the only writer of `BOARD.md` and
`LEARNINGS.md`. PC2 builds tickets and opens PRs; PC1 batches PC2's PRs into merge trains.

## How PC2 runs

Start it with `/loop /chief pc2`. In `pc2` mode the chief skill follows this file instead of the
full loop:

1. **Sync.** `git fetch -q origin`, then `git pull --ff-only` on `chore/agent-team-loop`, then read
   `BOARD.md`, `LEARNINGS.md` and this file. PC1 pushes the board to that branch after each merge.
2. **Pick tickets from PC2's lane only.** These are the `ready` tickets in departments
   **reporting, firm and ai**. Everything else belongs to PC1. Respect `depends_on`.
3. **No overlap.** Before starting a ticket, run
   `gh pr list --base claude/eloquent-maxwell-kjxxjc --state open --json number,files` and skip any
   ticket whose files touch an open PR's files. This covers PC1's PRs and open trains.
4. **Claim before building.** Open the PR as a draft early, labelled `pc2`, with the ticket id in
   the title (`T-xxx: ...`). This is what tells PC1 that the ticket is taken.
5. **Build.** Use the same agents and routing as the chief skill: `gemini-builder` for `by: gemini`
   tickets, and `builder` for the rest. Run the Fable `reviewer` for high-risk tickets. Use at most
   4 builders at once on PC2, and fewer if the CPU is above about 80%.
6. **When a ticket passes its gates,** mark the PR ready for review. Leave a comment on it with the
   gate results and any `Lessons:`. PC1 copies the lessons into `LEARNINGS.md` and puts the PR in
   the next train.
7. **PC2 never:**
   - merges anything;
   - opens trains or releases;
   - edits `BOARD.md` or `LEARNINGS.md`;
   - pushes to `main` or the integration branch;
   - force-pushes.

## PC1's side

Each tick, PC1 runs `gh pr list --label pc2 --state open`:
- for a ready PR, it marks the ticket `ci (pc2) PR #n` and puts it in the next train;
- for a draft PR, it marks the ticket `building (pc2)`.

## Owner rules (shared from PC1's memory)

- Keep working without stopping to ask between tasks; stop only when truly blocked.
- PRs go to the integration branch `claude/eloquent-maxwell-kjxxjc`. Releases to `main` need the
  owner's go-ahead.
- GitGuardian findings: fix them yourself and re-scan by pushing again; never ask the owner.
- Pensions are for Emirati and GCC national staff only (GPSSA/ADPF); N-64 is parked.
- `FX_RATE_FEED` is left unset; VAT uses the fallback rate with a warning.
- Public copy may only move or neutralise wording, never strengthen claims. Plan prices come only
  from `shared/plans.ts`.
- Never use `--dangerously-skip-permissions`. Never npm install inside a worktree. Never create or
  remove a node_modules junction.
