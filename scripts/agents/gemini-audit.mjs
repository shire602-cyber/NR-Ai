#!/usr/bin/env node
// Read-only UI information-load audit: one Gemini (agy) run per area over a detached snapshot
// worktree. Usage: node scripts/agents/gemini-audit.mjs --out <dir> [--areas a,b] [--concurrency 4]
//   [--min-quota 0.15] [--base origin/claude/eloquent-maxwell-kjxxjc] [--force]
// Output: <out>/<area>.json, <out>/_run.json, <out>/_findings.jsonl. Set AGY_BIN to override agy.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, "../..");
const WORKTREE = "C:/Users/arahm/muhasib-wt/ui-audit";
const SCHEMA = path.join(here, "audit-finding.schema.json");
// Session-only settings (never saved); reads are pre-allowed because headless mode cannot prompt.
const SETTINGS = JSON.stringify({ permissions: { allow: ["read_file"] } });
const PREAMBLE = `You are a product/UX auditor for Muhasib, a bilingual (English/Arabic) UAE accounting app for small businesses and their accountants. The owner says the app shows far too much information for a small-business product.
You are READ-ONLY: do not create or edit any file and do not run commands. Read the files and directories listed in the area JSON below (and anything they import that renders UI).
Judge from the end user's point of view what is shown on screen. Flag: too much information on one screen, duplicated information, jargon, dead or placeholder UI, inconsistency.
Be specific: give counts (cards, tabs, columns, metrics, sections, buttons) and quote visible labels. At most 15 findings, most important first. Every finding needs a concrete cut or simplification (remove X, collapse Y under "More", merge A and B, move to Settings).
Do NOT flag as overload anything required by UAE law or FTA (VAT 201 boxes, mandatory tax-invoice fields). Set touches_money_logic true if the fix would change calculations, posting or tax figures.
Finding ids are "<area id>-NN". Output only the structured JSON.

AREA:
`;
const USAGE =
  "Usage: node scripts/agents/gemini-audit.mjs --out <dir> [--areas a,b] [--concurrency 4] [--min-quota 0.15] [--base <ref>] [--force]";

function parseArgs(argv) {
  const o = {
    concurrency: "4",
    "min-quota": "0.15",
    base: "origin/claude/eloquent-maxwell-kjxxjc",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--force") o.force = true;
    else if (a === "--help" || a === "-h") o.help = true;
    else if (a.startsWith("--")) o[a.slice(2)] = argv[++i];
    else throw new Error(`Unexpected argument: ${a}`);
  }
  return o;
}

const sh = (cmd, args, opts = {}) =>
  spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 << 20, ...opts });
const git = (...args) => sh("git", ["-C", REPO, ...args]);
const readJson = (f) => (existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null);

function findAgy() {
  if (process.env.AGY_BIN) return process.env.AGY_BIN;
  if (sh(process.platform === "win32" ? "where" : "which", ["agy"]).status === 0) return "agy";
  const local = process.env.LOCALAPPDATA;
  const fallback = local && path.join(local, "agy", "bin", "agy.exe");
  return fallback && existsSync(fallback) ? fallback : null;
}

// One detached, throwaway snapshot at the base commit; reused when it is already at that commit.
function ensureWorktree(base) {
  const sha = git("rev-parse", base).stdout.trim();
  if (!sha) throw new Error(`Cannot resolve base ${base}`);
  if (existsSync(WORKTREE)) {
    const head = sh("git", ["-C", WORKTREE, "rev-parse", "HEAD"]).stdout.trim();
    if (head !== sha) sh("git", ["-C", WORKTREE, "checkout", "--detach", "-f", sha]);
    resetWorktree();
  } else {
    mkdirSync(path.dirname(WORKTREE), { recursive: true });
    const r = git("worktree", "add", "--detach", WORKTREE, sha);
    if (r.status !== 0) throw new Error(`worktree add failed: ${r.stderr}`);
  }
  return sha;
}
function resetWorktree() {
  sh("git", ["-C", WORKTREE, "checkout", "--", "."]);
  sh("git", ["-C", WORKTREE, "clean", "-fd"]);
}
const editedFiles = () =>
  sh("git", ["-C", WORKTREE, "status", "--porcelain", "--untracked-files=all"])
    .stdout.split(/\r?\n/)
    .filter(Boolean)
    .map((l) => l.slice(3));

// Lowest remaining_fraction across the Gemini 5h/weekly buckets; null when usage is unreadable.
function readQuota(agy) {
  const r = sh(agy, ["usage", "--json"], { timeout: 60_000, input: "" });
  try {
    const data = JSON.parse(r.stdout);
    const groups = (data.command?.data?.groups ?? []).filter((g) => /gemini/i.test(g.name));
    const buckets = groups
      .flatMap((g) => g.buckets ?? [])
      .filter((b) => /^gemini-(5h|weekly)$/.test(b.id));
    if (!buckets.length) return null;
    const low = buckets.reduce((a, b) => (b.remaining_fraction < a.remaining_fraction ? b : a));
    const resetKey = Object.keys(low).find((k) => /reset/i.test(k));
    // prettier-ignore
    return { fraction: low.remaining_fraction, bucket: low.id, resets: resetKey ? low[resetKey] : null,
      all: Object.fromEntries(buckets.map((b) => [b.id, b.remaining_fraction])) };
  } catch {
    return null;
  }
}

function runAgy(agy, area, mode) {
  // prettier-ignore
  const flags = { "--output-format": "json", "--json-schema": SCHEMA, "--mode": mode, "--model": area.model,
    "--effort": area.effort, "--print-timeout": "25m", "--settings": SETTINGS };
  const args = ["-p", PREAMBLE + JSON.stringify(area, null, 2), ...Object.entries(flags).flat()];
  return new Promise((resolve) => {
    const child = spawn(agy, args, { cwd: WORKTREE, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => resolve({ code: null, stdout, stderr: stderr + String(e) }));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const tryJson = (s) => {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};

function parseStructured(envelope) {
  const s = envelope?.structured_output;
  const obj = typeof s === "string" ? tryJson(s) : s;
  return obj && Array.isArray(obj.findings) ? obj : null;
}

async function auditArea(agy, area, outDir) {
  const started = Date.now();
  let mode = "plan",
    res,
    envelope = null,
    structured = null;
  for (;;) {
    res = await runAgy(agy, area, mode);
    try {
      envelope = JSON.parse(res.stdout);
    } catch {
      envelope = null;
    }
    structured = parseStructured(envelope);
    if (structured || mode !== "plan") break;
    mode = "accept-edits"; // plan mode rejected or empty: retry once, edits are detected below
  }
  const edited = editedFiles();
  if (edited.length) resetWorktree(); // concurrent runs share the snapshot, so attribution is approximate
  const softDenied = res.stderr.split(/\r?\n/).filter((l) => l.startsWith("jetski:"));
  const status = structured ? (edited.length ? "flagged_edits" : "ok") : "failed";
  if (structured) structured.area = area.id;
  // prettier-ignore
  const doc = structured ?? { area: area.id, findings: [], error: envelope?.error ?? "no structured_output",
    response: envelope?.response ?? res.stdout.slice(0, 4000), stderrTail: res.stderr.split("\n").slice(-15).join("\n") };
  writeFileSync(path.join(outDir, `${area.id}.json`), JSON.stringify(doc, null, 2));
  // prettier-ignore
  return { status, mode, model: area.model, effort: area.effort, findings: doc.findings.length,
    duration_seconds: Math.round((Date.now() - started) / 1000), usage: envelope?.usage ?? null,
    edited_files: edited, softDenied, exit_code: res.code };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.out) {
    console.log(USAGE);
    process.exit(opts.help ? 0 : 2);
  }
  const agy = findAgy();
  if (!agy) {
    console.error(
      "agy not found (PATH or %LOCALAPPDATA%/agy/bin/agy.exe). See docs/agents/GEMINI-BUILDER-SETUP.md"
    );
    process.exit(2);
  }
  const outDir = path.resolve(opts.out);
  mkdirSync(outDir, { recursive: true });
  const all = readJson(path.join(here, "audit-areas.json"));
  const wanted = opts.areas ? opts.areas.split(",").map((s) => s.trim()) : all.map((a) => a.id);
  const unknown = wanted.filter((id) => !all.some((a) => a.id === id));
  if (unknown.length) {
    console.error(`Unknown area(s): ${unknown}`);
    process.exit(2);
  }
  const queue = all.filter((a) => wanted.includes(a.id));
  const sha = ensureWorktree(opts.base);
  const runFile = path.join(outDir, "_run.json");
  const run = readJson(runFile) ?? { areas: {} };
  Object.assign(run, {
    base: opts.base,
    sha,
    worktree: WORKTREE,
    updated: new Date().toISOString(),
  });
  const minQuota = Number(opts["min-quota"]);
  let stop = null;

  const worker = async () => {
    while (queue.length && !stop) {
      const area = queue.shift();
      const prior = readJson(path.join(outDir, `${area.id}.json`));
      if (!opts.force && prior?.findings?.length) {
        run.areas[area.id] ??= { status: "ok", findings: prior.findings.length };
        run.areas[area.id].skipped = "resumed";
        continue;
      }
      const quota = readQuota(agy);
      run.quota_last = quota;
      if (quota && quota.fraction < minQuota) {
        stop = {
          reason: `${quota.bucket} remaining ${quota.fraction} < ${minQuota}`,
          resets: quota.resets,
        };
        queue.unshift(area);
        break;
      }
      run.areas[area.id] = await auditArea(agy, area, outDir);
      writeFileSync(runFile, JSON.stringify(run, null, 2));
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Number(opts.concurrency)) }, worker));
  for (const area of queue) run.areas[area.id] = { status: "skipped_quota", ...stop };
  writeFileSync(runFile, JSON.stringify(run, null, 2));

  const lines = [];
  for (const f of readdirSync(outDir).filter((n) => n.endsWith(".json") && !n.startsWith("_"))) {
    for (const finding of readJson(path.join(outDir, f))?.findings ?? [])
      lines.push(JSON.stringify(finding));
  }
  writeFileSync(
    path.join(outDir, "_findings.jsonl"),
    lines.join("\n") + (lines.length ? "\n" : "")
  );
  for (const [id, r] of Object.entries(run.areas)) {
    const tok = r.usage ? JSON.stringify(r.usage) : "-";
    console.log(
      `${id.padEnd(20)} ${String(r.status).padEnd(14)} findings=${r.findings ?? 0} tokens=${tok}${r.skipped ? ` (${r.skipped})` : ""}`
    );
  }
  if (stop) console.log(`Stopped on quota: ${stop.reason}; resets ${stop.resets ?? "unknown"}`);
  process.exit(Object.values(run.areas).some((r) => r.status === "failed") ? 1 : 0);
}
main().catch((e) => {
  console.error(e.message);
  process.exit(2);
});
