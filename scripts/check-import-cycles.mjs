#!/usr/bin/env node
// Guard: fail on NEW static import cycles among server/ (and the shared/ modules it pulls in).
//
// An import cycle can pass tsx, vitest and the DB tests yet deadlock the esbuild production bundle
// ("Detected unsettled top-level await": the app exits before readiness). T-171 hit this with
// server/middleware/auth.ts <-> companyRolePolicy.ts. This guard finds the strongly connected
// components (Tarjan) of the static runtime import graph and compares them to the committed
// baseline scripts/guard-baselines/import-cycles.json.
//
// - `import type`, `export type ... from` and imports whose every specifier is `type X` are erased
//   at build time and are skipped. Dynamic `import()` is not a static edge and is skipped.
// - Cycles are compared as sorted member lists. A new component, or a baseline component that
//   gains a member, fails. A component that shrinks or disappears passes with a hint to run
//   `--update`; the baseline may only move down.
//
// Usage: node scripts/check-import-cycles.mjs [--root dir] [--baseline file] [--update] [--json]

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const EXTS = [".ts", ".tsx", ".mts", ".js", ".mjs"];
const SKIP_DIRS = new Set(["node_modules", "dist", ".git", ".claude", ".claire", "coverage"]);

function walk(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|mts|js|mjs)$/.test(name) && !/\.(test|spec)\.[mc]?[jt]sx?$/.test(name)) {
      out.push(full);
    }
  }
}

/** Runtime (non-type) module specifiers of a source file. */
export function runtimeSpecifiers(source) {
  const src = source.replace(/\/\*[\s\S]*?\*\//g, "");
  const specs = [];
  const re = /^[ \t]*(?:import|export)\s+(type\s+)?([^;'"]*?)\s*from\s*["']([^"']+)["']/gm;
  let m;
  while ((m = re.exec(src))) {
    if (m[1]) continue;
    const named = /^\{([^}]*)\}$/.exec(m[2].trim());
    if (named) {
      const items = named[1]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (items.length > 0 && items.every((s) => /^type\s/.test(s))) continue;
    }
    specs.push(m[3]);
  }
  const side = /^[ \t]*import\s*["']([^"']+)["']/gm;
  while ((m = side.exec(src))) specs.push(m[1]);
  return specs;
}

function resolveSpec(root, fromFile, spec, fileSet) {
  let base;
  if (spec.startsWith(".")) base = resolve(dirname(fromFile), spec);
  else if (spec.startsWith("@shared/")) base = join(root, "shared", spec.slice("@shared/".length));
  else return null;
  base = resolve(base);
  const stripped = base.replace(/\.(m?js)$/, "");
  const candidates = [base, ...EXTS.map((e) => base + e), ...EXTS.map((e) => stripped + e)];
  for (const e of EXTS) candidates.push(join(base, "index" + e));
  for (const c of candidates) if (fileSet.has(c)) return c;
  return null;
}

/** Strongly connected components of the runtime import graph that include a server/ module. */
export function findCycles(root) {
  const files = [];
  walk(join(root, "server"), files);
  walk(join(root, "shared"), files); // nodes too, so a cycle running through shared/ is seen
  const all = [...new Set(files.map((f) => resolve(f)))];
  const fileSet = new Set(all);
  const graph = new Map();
  for (const f of all) {
    const edges = new Set();
    for (const spec of runtimeSpecifiers(readFileSync(f, "utf8"))) {
      const to = resolveSpec(root, f, spec, fileSet);
      if (to) edges.add(to);
    }
    graph.set(f, [...edges]);
  }
  const rel = (f) => relative(root, f).split(sep).join("/");
  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const sccs = [];
  let counter = 0;
  // Iterative Tarjan: the graph is large enough that recursion could overflow.
  for (const start of all) {
    if (index.has(start)) continue;
    const work = [[start, 0]];
    index.set(start, counter);
    low.set(start, counter++);
    stack.push(start);
    onStack.add(start);
    while (work.length) {
      const frame = work[work.length - 1];
      const v = frame[0];
      const edges = graph.get(v);
      if (frame[1] < edges.length) {
        const w = edges[frame[1]++];
        if (!index.has(w)) {
          index.set(w, counter);
          low.set(w, counter++);
          stack.push(w);
          onStack.add(w);
          work.push([w, 0]);
        } else if (onStack.has(w)) {
          low.set(v, Math.min(low.get(v), index.get(w)));
        }
      } else {
        work.pop();
        if (work.length) {
          const parent = work[work.length - 1][0];
          low.set(parent, Math.min(low.get(parent), low.get(v)));
        }
        if (low.get(v) === index.get(v)) {
          const comp = [];
          let w;
          do {
            w = stack.pop();
            onStack.delete(w);
            comp.push(w);
          } while (w !== v);
          if (comp.length > 1 || graph.get(v).includes(v)) sccs.push(comp.map(rel).sort());
        }
      }
    }
  }
  return sccs
    .filter((c) => c.some((f) => f.startsWith("server/")))
    .sort((a, b) => a[0].localeCompare(b[0]));
}

/**
 * Compare current components with the baseline. A component equal to, or a subset of, a baseline
 * component is fine (a subset is a shrink). Anything else is new, or a baseline component that grew.
 * @returns {{ added: string[][], grown: string[][], shrunk: string[][] }}
 */
export function compareToBaseline(current, baseline) {
  const key = (c) => c.join("\n");
  const added = [];
  const grown = [];
  for (const c of current) {
    if (baseline.some((b) => c.every((f) => b.includes(f)))) continue;
    (baseline.some((b) => b.some((f) => c.includes(f))) ? grown : added).push(c);
  }
  const curKeys = new Set(current.map(key));
  const shrunk = baseline.filter((b) => !curKeys.has(key(b)));
  return { added, grown, shrunk };
}

function main() {
  const argv = process.argv.slice(2);
  const arg = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : null;
  };
  const root = arg("--root") ? resolve(arg("--root")) : repoRoot;
  const baselineFile =
    arg("--baseline") ?? join(repoRoot, "scripts/guard-baselines/import-cycles.json");
  const current = findCycles(root);

  if (argv.includes("--update")) {
    writeFileSync(baselineFile, JSON.stringify({ cycles: current }, null, 2) + "\n");
    console.log(`import-cycles baseline updated: ${current.length} cycle group(s)`);
    return;
  }
  const baseline = existsSync(baselineFile)
    ? (JSON.parse(readFileSync(baselineFile, "utf8")).cycles ?? [])
    : [];
  const { added, grown, shrunk } = compareToBaseline(current, baseline);
  if (argv.includes("--json")) console.log(JSON.stringify({ current, added, grown, shrunk }));
  for (const c of added) {
    console.error(`✗ new import cycle (${c.length} modules): ${c.join(" <-> ")}`);
  }
  for (const c of grown) {
    console.error(`✗ baselined import cycle grew (${c.length} modules now): ${c.join(" <-> ")}`);
  }
  if (added.length || grown.length) {
    console.error(
      "  A static import cycle can deadlock the esbuild production bundle (unsettled top-level await). " +
        "Break it with a type-only import, a dynamic import() or by moving the shared code."
    );
    process.exit(1);
  }
  if (shrunk.length) {
    console.log(
      `import-cycles: ${shrunk.length} baselined cycle group(s) shrank or vanished; run ` +
        "`node scripts/check-import-cycles.mjs --update` to lower the baseline."
    );
  }
  console.log(`✓ import-cycles: no new cycles (${current.length} baselined group(s))`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
