# Setting up the second computer (PC2)

These steps take about 30–45 minutes, mostly waiting for installs. Lane rules are in
`.claude/team/COMPUTERS.md`.

## 1. Install the tools

- Git for Windows: https://git-scm.com
- Node.js 20.19 or newer (LTS): https://nodejs.org
- GitHub CLI (`gh`): https://cli.github.com. Then run `gh auth login` and sign in with the same
  GitHub account.
- The Claude desktop app, signed in with the same Claude account. Open the Code tab.
- Antigravity CLI (`agy`), for the Gemini builders. Follow `docs/agents/GEMINI-BUILDER-SETUP.md`:
  install it, run `agy` once and sign in with Google, then check that `agy usage --json` works.

## 2. Get the repo

```powershell
mkdir $HOME\Projects; cd $HOME\Projects
git clone https://github.com/shire602-cyber/NR-Ai.git
cd NR-Ai
git checkout chore/agent-team-loop
npm ci
copy .env.example .env    # then set DATABASE_URL, SESSION_SECRET, JWT_SECRET (copy from PC1's .env)
```

## 3. Builder worktree folder

Builders work in git worktrees under `$HOME\muhasib-wt\`. They share one `node_modules` in that
folder, so they never install anything themselves. Create it once:

```powershell
mkdir $HOME\muhasib-wt
cd $HOME\muhasib-wt
copy ..\Projects\NR-Ai\package.json, ..\Projects\NR-Ai\package-lock.json .
npm ci
del package.json, package-lock.json
```

The agent files use the path `C:/Users/arahm/muhasib-wt/`. If the Windows user name on PC2 is not
`arahm`, tell the chief once at the start ("worktrees live in C:/Users/<name>/muhasib-wt") and it
will brief builders with that path.

## 4. Start

Open the Claude desktop app, open the `NR-Ai` folder in the Code tab, choose Opus, and type:

```
/loop /chief pc2
```

Leave PC1 running `/loop /chief` as usual. PC1 picks up PC2's PRs (label `pc2`) and merges them
in trains.

## Limits shared by both computers

Both computers use the same accounts, so they share the same limits:

- **Claude.** Both computers count against one Claude plan's usage limits.
- **Gemini (Antigravity).** Both computers share one weekly and five-hour quota if PC2 signs in with
  the same Google account. Check with `agy usage --json`.
- **GitHub Actions.** CI runners are shared, so more PRs at once means a longer CI queue.

A second computer speeds things up mainly by adding CPU for builders. PC1 slows down above about 6
builders.
