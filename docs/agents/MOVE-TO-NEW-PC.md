# Moving the team to a new PC (2026-12-11)

State when PC1 was saved: integration `claude/eloquent-maxwell-kjxxjc` at 58d869fdb; release PR
#1388 was open and green; the board, agents and skills are on `chore/agent-team-loop`.

## On the new PC (Windows)

1. Install Git, Node 20.19+, GitHub CLI and the Claude desktop app; run `gh auth login`.
2. `git config --global core.longpaths true`
3. `git clone https://github.com/shire602-cyber/NR-Ai.git C:\Users\<you>\Projects\NR-Ai` (put it on the SSD)
4. `git checkout chore/agent-team-loop`, then `npm ci`.
5. Copy `.env` (and `.env.local`) from the old PC by USB. They are never in git.
6. Copy Claude's notes from the private bundle into
   `C:\Users\<you>\.claude\projects\<project-folder>\memory`.
7. Install `agy` (docs/agents/GEMINI-BUILDER-SETUP.md) and create the shared `node_modules` folder
   for worktrees (docs/agents/SECOND-MACHINE.md, section 3).
8. Until after launch, do not start `/loop /chief` here: PC1 keeps merging and releasing. After
   launch, stop the chief on PC1 first, then start it here. Only one computer may merge. Then update
   the PC1 paths and limits in `.claude/team/COMPUTERS.md`.
9. CI moves here after launch: see `docs/release/BUILD-SERVER.md`.

## Unfinished work

Uncommitted work from the old PC is on `wip/pc1/*` (not reviewed, not for merging as is). Most of it
is old and may already be superseded; check the ticket on the board before using any of it.

## Not in this repo

- Patch branches held only on the Mac (PC2). Push them from the Mac.
- `.env` files, Claude's notes and owner documents. This repo is public, so they move by USB.
