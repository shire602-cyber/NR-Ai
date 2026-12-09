#!/usr/bin/env node
// Runs Google's Antigravity CLI (`agy`) headless on a brief, inside a worktree, and writes a
// result JSON. Used by the gemini-builder agent (.claude/agents/gemini-builder.md).
// Exit codes: 0 = SUCCESS, >=1 changed file, none forbidden/outside the brief; 3 = forbidden or
// outside-brief files present (wins over everything else); 1 = other failure; 2 = usage, agy missing
// or refused worktree.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const OWNER_CHECKOUT = "c:/users/arahm/projects/nr-ai";
const USAGE = `Usage: node scripts/agents/run-gemini.mjs --worktree <abs path> --brief <abs path to brief.md>
  [--files a,b] [--check-only] [--model gemini-4-neon-high] [--effort high] [--timeout 20m] [--out <abs json path>]

Runs \`agy -p\` headless (accept-edits mode) with cwd = the worktree, then records the changed files.
--files: comma list of files the brief allows; other changed files are reported as outsideBrief.
--check-only: skip agy and only run the changed/forbidden/outside checks on the worktree.
Exit 0 ok, 3 forbidden/outside files, 1 other failure, 2 usage/agy missing. Never uses --dangerously-skip-permissions.`;

// Gemini must never change these (ledger, tax, money, schema, tenancy, RBAC, auth, secrets, deps, CI).
const FORBIDDEN_PREFIXES = [
  "server/ledger/",
  "server/tax/",
  "server/reporting/",
  "server/tenancy/",
  "shared/money.ts",
  "shared/schema.ts",
  "shared/schema/",
  "migrations/",
  "server/middleware/companyrolepolicy.ts",
  "shared/permissions.ts",
  "shared/access.ts",
  "shared/plans.ts",
  "server/outbox/",
  "package.json",
  "package-lock.json",
  ".github/",
];
const FORBIDDEN_PATTERNS = [/(^|\/)(auth|session)[^/]*\.(ts|tsx)$/i, /(^|\/)\.env[^/]*$/i];

// Session-only settings (never saved): headless mode cannot prompt, so reads must be pre-allowed.
// Edits are covered by --mode accept-edits; other shell commands stay denied. Outside the worktree only
// the team lessons folder is reachable (--add-dir); no blanket allowNonWorkspaceAccess.
// Read-only search commands are pre-allowed: headless agy cannot prompt, and Gemini gives up (0 edits)
// when grep/ls/git-read are soft-denied. Nothing that writes, installs, commits or pushes is allowed.
const SESSION_SETTINGS = JSON.stringify({
  permissions: {
    allow: [
      "read_file",
      "list_dir",
      "find_by_name",
      "grep_search",
      "command(regex:^(rg|grep|findstr|ls|dir|cat|type|head|tail|wc)( .*)?$)",
      "command(regex:^git (status|diff|log|show|grep|ls-files)( .*)?$)",
    ],
  },
});
const LESSONS_DIR = "C:/Users/arahm/Projects/NR-Ai/.claude/team";

const INSTALL_HINT =
  "agy (Antigravity CLI) was not found on PATH. Install (Windows): irm https://antigravity.google/cli/install.ps1 | iex\n" +
  "then run `agy` once interactively to sign in. See docs/agents/GEMINI-BUILDER-SETUP.md.";

const PREAMBLE = `You are a code-editing worker on the Muhasib repository. Your cwd is the worktree you must edit.
1. First read AGENTS.md in the repo root and C:/Users/arahm/Projects/NR-Ai/.claude/team/LEARNINGS.md. Follow the hard rules in them.
2. Edit only the files the brief below names. Do not refactor or touch anything else.
3. Never run npm install or npm ci. Never run git commit, push, stash, reset or checkout. Never touch migrations/, server/ledger/, server/tax/ or shared/schema*.
4. Do not weaken, skip or delete tests to make them pass.
5. NEVER use the run_command tool (no PowerShell, cmd, git, npm or any shell command): it is blocked here and one blocked command ends the whole run with no edits. To explore, use only your built-in list_dir, find_by_name, grep_search and read_file tools; to change code, use your file edit tools.
6. When done, end with a short summary: files changed, and anything unfinished or uncertain.

BRIEF:
`;

function parseArgs(argv) {
  // The model slug already carries the effort level; --effort is passed only when asked for.
  const opts = { model: "gemini-4-neon-high", timeout: "20m" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--check-only") opts.checkOnly = true;
    else if (a.startsWith("--")) opts[a.slice(2)] = argv[++i];
    else throw new Error(`Unexpected argument: ${a}`);
  }
  return opts;
}

function run(cmd, args, cwd) {
  return spawnSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

const lines = (text) => text.split(/\r?\n/);
const norm = (f) => f.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();

// Porcelain line: "XY path", or "R  old -> new" for renames; paths with spaces are quoted.
function parsePorcelain(text) {
  return lines(text)
    .filter(Boolean)
    .map((line) => {
      let p = line.slice(3);
      if (p.includes(" -> ")) p = p.split(" -> ").pop();
      return p.replace(/^"(.*)"$/, "$1");
    });
}

const isForbidden = (f) =>
  FORBIDDEN_PREFIXES.some((p) => norm(f).startsWith(p)) ||
  FORBIDDEN_PATTERNS.some((re) => re.test(norm(f)));

// Windows: PATH first, then agy's default install dir (a session PATH may predate the install).
function findAgy() {
  const finder = process.platform === "win32" ? "where" : "which";
  const found = run(finder, ["agy"]);
  if (found.status === 0) return "agy";
  const local = process.env.LOCALAPPDATA;
  const fallback = local && path.join(local, "agy", "bin", "agy.exe");
  return fallback && existsSync(fallback) ? fallback : null;
}

function fail(message) {
  console.error(message);
  process.exit(2);
}

let opts;
try {
  opts = parseArgs(process.argv.slice(2));
} catch (err) {
  fail(`${err.message}\n${USAGE}`);
}
if (opts.help) {
  console.log(USAGE);
  process.exit(0);
}
if (!opts.worktree || (!opts.brief && !opts.checkOnly)) fail(USAGE);

const worktree = path.resolve(opts.worktree);
const normalised = worktree.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
if (normalised === OWNER_CHECKOUT) {
  fail("Refusing to run in the owner's checkout C:/Users/arahm/Projects/NR-Ai. Use a worktree.");
}

const briefText = opts.checkOnly ? "" : readFileSync(path.resolve(opts.brief), "utf8");
const agyPath = opts.checkOnly ? null : findAgy();
if (!opts.checkOnly && !agyPath) fail(INSTALL_HINT);

let agy = { status: null, stdout: "", stderr: "" };
if (!opts.checkOnly) {
  const args = [
    "-p",
    PREAMBLE + briefText,
    "--output-format",
    "json",
    "--mode",
    "accept-edits",
    "--model",
    opts.model,
    "--print-timeout",
    opts.timeout,
    ...(opts.effort ? ["--effort", opts.effort] : []),
    "--settings",
    SESSION_SETTINGS,
    "--add-dir",
    LESSONS_DIR,
  ];
  // No shell: the multi-line prompt goes straight into argv (agy installs as an .exe).
  agy = run(agyPath, args, worktree);
}

const stderr = agy.stderr || "";
let envelope = null;
try {
  envelope = JSON.parse(agy.stdout || "");
} catch {
  // stdout was not a single JSON envelope; leave envelope null and report it.
}

const status = opts.checkOnly
  ? "CHECK_ONLY"
  : (envelope?.status ?? (agy.error ? "SPAWN_ERROR" : "NO_ENVELOPE"));
const git = run("git", ["-C", worktree, "status", "--porcelain", "--untracked-files=all"]);
const changedFiles = parsePorcelain(git.stdout || "");
const forbiddenFiles = changedFiles.filter(isForbidden);
const allowed = opts.files ? new Set(opts.files.split(",").map((f) => norm(f.trim()))) : null;
const outsideBrief = allowed ? changedFiles.filter((f) => !allowed.has(norm(f))) : [];
const softDenied = lines(stderr).filter((line) => /den(y|ied)|approval|permission/i.test(line));

const result = {
  status,
  exitCode: agy.status,
  changedFiles,
  forbiddenFiles,
  outsideBrief,
  softDenied,
  response: envelope?.response ?? null,
  error: envelope?.error ?? (agy.error ? String(agy.error) : null),
  usage: envelope?.usage ?? null,
  stderrTail: lines(stderr).slice(-30).join("\n"),
  stdoutHead: envelope || opts.checkOnly ? undefined : (agy.stdout || "").slice(0, 2000),
};

const json = JSON.stringify(result, null, 2);
if (opts.out) {
  mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
  writeFileSync(path.resolve(opts.out), json);
}
console.log(json);

// Exit 0 does not prove work happened (denied actions are soft), so require changed files too.
const rejected = forbiddenFiles.length > 0 || outsideBrief.length > 0;
const ok = (opts.checkOnly || status === "SUCCESS") && changedFiles.length > 0;
const code = rejected ? 3 : ok ? 0 : 1;
const verdict = rejected
  ? `REJECTED: forbidden=[${forbiddenFiles}] outsideBrief=[${outsideBrief}]`
  : ok
    ? `OK: ${changedFiles.length} changed file(s)`
    : `FAILED: status=${status}, ${changedFiles.length} changed file(s)`;
console.error(`run-gemini: ${verdict} (exit ${code})`);
process.exit(code);
