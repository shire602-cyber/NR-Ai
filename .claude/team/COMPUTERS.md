# Running the team on more than one computer

Owner decision, 2026-12-09: the team runs on two computers to get more builders running in
parallel. Setup steps are in `docs/agents/SECOND-MACHINE.md`.

## Roles

| | PC1 (main computer) | PC2 (second computer) |
|---|---|---|
| Start command | `/loop /chief` | `/loop /chief pc2` |
| Lane (`ready` tickets it takes) | ledger, tax, frontend, platform | reporting, firm, ai |
| Builds tickets and opens PRs | yes | yes, labelled `pc2` |
| Merge trains, merges, releases | **only PC1** | never |
| Writes `BOARD.md` and `LEARNINGS.md` | **only PC1** | never (reads them) |
| Triages Codex issues, runs PM audits | yes | no |
| Max builders (owner 2026-12-10) | 7, fewer when CPU is above ~80% | 17 (24-core M4 Pro Mac; the extra 7 are Gemini builders), fewer when CPU is above ~80% |

Each computer counts its own agents against its own `max_agents` and `max_builders`. CPU is per
machine, so check the load locally before starting a builder.

## Paths on each computer

Agent files and the skill use two placeholders instead of literal paths.

| Placeholder | Meaning | PC1 (Windows, user arahm) | PC2 (macOS) |
|---|---|---|---|
| `<repo>` | the owner checkout; never edited by builders | `C:/Users/arahm/Projects/NR-Ai` | `~/Projects/NR-Ai` |
| `<wt>` | worktree root, with the shared `node_modules` | `C:/Users/arahm/muhasib-wt` | `~/muhasib-wt` |
| lessons | `<repo>/.claude/team/LEARNINGS.md` | same, under `<repo>` | same, under `<repo>` |

Use absolute paths when running tools (on macOS, expand `~` to the full home path). The scripts in
`scripts/agents/` derive these themselves: the owner checkout from `git rev-parse --git-common-dir`,
and `<wt>` from `MUHASIB_WT` (default `~/muhasib-wt`). `AGY_BIN` overrides the `agy` location.

Windows-only advice: CRLF working-tree line endings (git stores LF) and `prettier --end-of-line auto`,
and `cmd /c rmdir <worktree>
ode_modules` before removing a worktree that has a junction. On macOS
files are LF, so plain `prettier --check` is right and there are no junctions.

## Lanes and handover

- **A lane is empty.** When one computer's lane has no `ready` ticket it can start (all blocked by
  overlap or dependencies), it may take a ticket from the other lane. First it opens the draft PR
  (the claim), then it builds. It never takes a ticket that already has an open PR.
- **One computer is off.** When the other computer has opened no PR and pushed no commit for 12
  hours, the running computer takes both lanes. PC1 still does all merging; if PC1 is the one off,
  PC2 keeps building and opening PRs, and they wait for PC1.
- **The owner can move a department between lanes.** Edit the table above and push it.

## Rules for both computers

1. **Sync first, every tick.** Run `git fetch -q origin`, then on `chore/agent-team-loop` run
   `git pull --ff-only`. PC1 pushes the board and lessons to that branch after each merge or
   decision, so PC2 sees current ticket status.
2. **Claim before building.** Open the PR as a draft early, with the ticket id in the title
   (`T-xxx: ...`). PC2 also adds the label `pc2`. An open PR, draft or not, means the ticket is
   taken.
3. **No file overlap.** Before starting a ticket, run
   `gh pr list --base claude/eloquent-maxwell-kjxxjc --state open --json number,files`. Skip any
   ticket whose files touch an open PR's files, including open trains.
4. **Branch names are unique per computer.** PC1 uses `agent/t<id>-...`; PC2 uses
   `pc2/t<id>-...`. Never push to the other computer's branch.
5. **Gemini first on both** (the Routing rule in `.claude/skills/chief/SKILL.md`). If both
   computers are signed in to the same Google account, they share one Gemini quota. Each one checks
   `agy usage --json` before starting a Gemini ticket, and stops using Gemini below the floor
   (10% weekly or 5% five-hour).
   - **More Gemini quota:** sign PC2 in to a different Google account that has its own Antigravity
     plan, then record which account each computer uses here.
6. **Claude usage is shared.** Both computers use the owner's one Claude plan. Both keep Opus for
   orchestration and Fable for judgement only. Hands-on work goes to Gemini, and to Sonnet only when
   the Routing rule says so.
7. **CI is shared.** GitHub Actions runners serve both computers. PC2 cancels its own superseded
   per-PR runs. PC1 cancels per-PR runs once their PRs are in a train.
8. **When a PR is ready**, the computer that built it marks it ready for review and comments on it
   with the gate results and any `Lessons:`. PC1 copies new lessons into `LEARNINGS.md`.
9. **Worktree paths are per computer.** See "Paths on each computer" below. The shared
   `node_modules` in `<wt>` is installed once, by hand (see `SECOND-MACHINE.md`). Builders never
   install anything.
10. **Never:**
    - push to `main` or the integration branch;
    - force-push;
    - use `--dangerously-skip-permissions`;
    - edit `~/.gemini`;
    - stop or archive the other computer's sessions.

## PC1's extra duties each tick

Run `gh pr list --label pc2 --state open`:
- a draft PR: mark its ticket `building (pc2)`;
- a ready PR: mark its ticket `ci (pc2) PR #n` and include it in the next train.

When a PC2 PR fails in a train, PC1 fixes it on the train branch. PC1 does not ask PC2.

## Owner rules (copied from PC1's memory so both computers follow them)

- Keep working without stopping to ask between tasks; stop only when truly blocked.
- PRs target the integration branch `claude/eloquent-maxwell-kjxxjc`. Releases to `main` need the
  owner's go-ahead.
- GitGuardian findings: fix them yourself and re-scan by pushing again; never ask the owner.
- Pensions are for Emirati and GCC national staff only (GPSSA/ADPF); N-64 is parked.
- `FX_RATE_FEED` is left unset; VAT uses the fallback rate with a warning.
- Public copy may only move or neutralise wording, never strengthen claims. Plan prices come only
  from `shared/plans.ts`.
- Never npm install inside a worktree. Never create or remove a node_modules junction.
