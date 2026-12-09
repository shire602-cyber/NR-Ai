# Setting up the second computer (PC2, macOS)

PC2 is a 24-core M4 Pro Mac. These steps take about 30-45 minutes, mostly waiting for installs.
Lane rules and the path table are in `.claude/team/COMPUTERS.md`.

## 1. Install the tools

```bash
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"   # Homebrew; follow its "Next steps" to put brew on PATH
brew install git node@20 gh
echo 'export PATH="/opt/homebrew/opt/node@20/bin:$PATH"' >> ~/.zprofile && exec zsh -l
node --version     # must be 20.19 or newer; if brew's node@20 is older, use: brew install node@22
gh auth login      # same GitHub account as PC1
```

- The Claude desktop app (macOS), signed in with the same Claude account. Open the Code tab.
- Antigravity CLI (`agy`), for the Gemini builders: use the official macOS install from
  antigravity.google (https://antigravity.google/docs/install/), then run `agy` once to sign in with
  Google and verify with `agy --version` and `agy usage --json`. The script finds `agy` on PATH, then
  `~/.local/bin/agy` and `/opt/homebrew/bin/agy`; set `AGY_BIN` if it lands elsewhere. See
  `docs/agents/GEMINI-BUILDER-SETUP.md`.

## 2. Get the repo

```bash
mkdir -p ~/Projects && cd ~/Projects
git clone https://github.com/shire602-cyber/NR-Ai.git
cd NR-Ai
git checkout chore/agent-team-loop
npm ci
cp .env.example .env    # then set DATABASE_URL, SESSION_SECRET, JWT_SECRET (copy from PC1's .env)
```

## 3. Builder worktree folder

Builders work in git worktrees under `~/muhasib-wt/`. They share one `node_modules` in that folder,
so they never install anything themselves. Create it once:

```bash
mkdir -p ~/muhasib-wt && cd ~/muhasib-wt
cp ~/Projects/NR-Ai/package.json ~/Projects/NR-Ai/package-lock.json .
npm ci
rm package.json package-lock.json
```

In the agent files `<repo>` is `~/Projects/NR-Ai` and `<wt>` is `~/muhasib-wt`. Tell the chief to
expand `~` to the full home path when briefing builders (tools want absolute paths). To use another
folder, set `MUHASIB_WT` in the shell that runs the scripts.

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

A second computer speeds things up mainly by adding CPU for builders. PC1 (Windows) slows down above about 6
builders; PC2 handles 10.
