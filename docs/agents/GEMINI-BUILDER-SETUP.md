# Gemini builder: owner setup

The `gemini-builder` agent (`.claude/agents/gemini-builder.md`) lets a cheap Claude Haiku driver hand
the code edits of low-risk tickets to Google's Antigravity CLI (`agy`) running Gemini 4 Neon
headless. The driver then reviews the diff, runs the gates and opens the PR. High-risk tickets stay
with `builder` and the Fable `reviewer`. The driver script is `scripts/agents/run-gemini.mjs`.

`agy` is not installed on this machine yet. Nothing routes to Gemini until you do the steps below;
until then the chief gets `gemini-unavailable` and reroutes to `builder`.

## Windows vs macOS

|                   | Windows (PC1)                                                                    | macOS (PC2)                                                                 |
| ----------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Install           | `irm https://antigravity.google/cli/install.ps1                                  | iex`                                                                        | the official macOS install from antigravity.google; verify with `agy --version` |
| Binary            | `%LOCALAPPDATA%agyinagy.exe`                                                     | `~/.local/bin/agy` or `/opt/homebrew/bin/agy`                               |
| Credentials       | Windows Credential Manager                                                       | macOS Keychain                                                              |
| Paths in commands | `<repo>` = `C:/Users/arahm/Projects/NR-Ai`, `<wt>` = `C:/Users/arahm/muhasib-wt` | `<repo>` = `~/Projects/NR-Ai`, `<wt>` = `~/muhasib-wt` (use absolute paths) |

The scripts look for `agy` via `AGY_BIN`, then PATH, then the per-platform default above, and run it
without a shell on both. The macOS installer URL is not verified here: follow antigravity.google.

## Checklist

1. Install. The documented command is a pipe-to-iex of a remote script, so read the script first:
   ```
   irm https://antigravity.google/cli/install.ps1 | more      # inspect
   irm https://antigravity.google/cli/install.ps1 | iex       # then install
   ```
   It installs to `%LOCALAPPDATA%\agy\bin`. Open a new shell and check `agy --version`.
2. Sign in once: run `agy` interactively and complete the Google OAuth in the browser. Credentials go
   to Windows Credential Manager. Headless runs without cached credentials exit 1 with
   `authentication required`.
3. Confirm the model slug: `agy models`. The script defaults to `gemini-4-neon-high`; an unknown
   slug exits 1 with no fallback. Pass `--model` to change it (for example `gemini-4-neon-xhigh`).
4. Check quota: `agy usage --json`.
5. Settings: `~/.gemini/antigravity-cli/settings.json`. Headless runs soft-deny any action that
   needs approval (the run continues and exits 0, with a notice on stderr), so allow only what is
   safe. Suggested start, read-only git and the repo's check tools:
   ```json
   {
     "permissions": {
       "allow": [
         "command(regex:^git (status|diff|log|show)( [A-Za-z0-9_./:=,@%+^-]+)*$)",
         "command(regex:^node [A-Za-z0-9_./:=,@%+^-]+(vitest|eslint|prettier)[A-Za-z0-9_./:=,@%+^ -]*$)"
       ]
     }
   }
   ```
   Workspace trust is a one-time prompt. A `trustedWorkspaces` settings key exists, but its shape is
   unverified: check the agy docs before writing it, or accept the trust prompt once by running `agy`
   interactively in a throwaway worktree. Never use `--dangerously-skip-permissions`; the script and
   agent never do.
6. Smoke test on a throwaway worktree (not the owner checkout):
   ```
   git -C <repo> worktree add <wt>/gemini-smoke -b smoke/gemini origin/claude/eloquent-maxwell-kjxxjc
   echo "Add one sentence to the top of docs/agents/GEMINI-BUILDER-SETUP.md saying it was smoke tested. Files: docs/agents/GEMINI-BUILDER-SETUP.md" > <wt>/gemini-smoke.brief.md
   node <repo>/scripts/agents/run-gemini.mjs --worktree <wt>/gemini-smoke --brief <wt>/gemini-smoke.brief.md --out <wt>/gemini-smoke.result.json
   ```
   Expect `status: SUCCESS` and the file in `changedFiles`. Then remove the worktree and branch.
   If `softDenied` is non-empty or nothing changed, an edit was denied: adjust the settings above.

## Script exit codes and PATH

`scripts/agents/run-gemini.mjs` finds `agy` on PATH, then falls back to `%LOCALAPPDATA%agyinagy.exe`
(a session PATH may predate the install). `--files a,b` lists the files the brief allows;
`--expect-new a,b` lists NEW files the brief asks for: if any is missing afterwards the status is `missing-new-files` (exit 1); zero changed files is `no-changes` (exit 1). `--check-only` skips agy and only re-checks the worktree (status `CHECK_ONLY`).

| Exit | Meaning                                                                                                                                                                                       |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | agy SUCCESS (or `--check-only`), at least one changed file, none forbidden or outside the brief                                                                                               |
| 1    | other failure: status not SUCCESS, no changed files, spawn error                                                                                                                              |
| 2    | usage error, agy not found, or refused owner checkout                                                                                                                                         |
| 3    | `forbiddenFiles` (ledger, tax, reporting, tenancy, money, schema, migrations, RBAC, plans, outbox, auth/session, .env, package files, .github) or `outsideBrief` non-empty; wins over 0 and 1 |

The script passes session-only `--settings` (never saved) with grants in agy's `action(target)` syntax: `read_file(<worktree>)`, `write_file(<worktree>)`, `read_file(<repo>/.claude/team)`, read-only `read_file` of the shared `node_modules` dirs, and a few read-only `command(regex:...)` rules (single plain commands only: the regexes live in `scripts/agents/agy-grants.mjs` and reject `; & | > < ` $( )`newlines,`..`/absolute paths, git `--output`/`-o`/`-c`/`--ext-diff`/`--textconv`and rg`--pre`; check them with `node scripts/agents/run-gemini.mjs --self-test`), plus `--add-dir <repo>/.claude/team`. A bare tool name such as `"read_file"`is an **invalid grant and is silently ignored**. It deliberately does not set`allowNonWorkspaceAccess`(that would expose`.env` files elsewhere on disk).

### Why headless runs ended with SUCCESS and no new files (T-863, T-889, PC2)

Gemini sometimes reads a library file under the shared `node_modules` (for example `cmdk/dist/index.mjs`). That path resolves outside the worktree, so the read is soft-denied (`denied_actions: [read_file]` in the agy result), and the denial cancels the whole turn: status SUCCESS, empty response, nothing written. Fixed by granting read-only access to the `node_modules` dirs, and by `--expect-new` / `no-changes` so a silent run can no longer pass. The result JSON now has `deniedActions`.

## Privacy

Repository code in the worktree, plus the brief, is sent to Google. Do not route anything to Gemini
that you would not send to Google. The high-risk areas are excluded by the routing rules, but secrets
in a worktree (a stray `.env`) would be visible to the CLI: keep none there.

## Not documented (verify yourself)

- Whether `AGENTS.md` / `GEMINI.md` are read automatically (the script's prompt tells Gemini to read them).
- The Windows exit code on timeout or `CANCELED`; the script treats any status other than `SUCCESS` as failure.
- Terms of use for running the CLI from an automated harness.
- The exact `trustedWorkspaces` shape.

## Turning it off

Route nothing to `gemini-builder`: the chief only uses it for low-risk tickets and falls back to
`builder` on `gemini-unavailable`. Uninstalling `agy` has the same effect.

## Sources

- https://antigravity.google/docs/cli/
- https://antigravity.google/docs/cli/headless/
- https://antigravity.google/docs/cli/reference/
- https://antigravity.google/docs/install/
