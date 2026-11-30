#!/usr/bin/env node
// T-131 / T-165 guard: fail on a NEW company-scoped route (path with :companyId or /companies/:id)
// whose registration has no recognised company-scope check.
//
// requirePermission and the global company policy let platform admins and every NR firm role
// through with no company check (companyRolePolicy.bypassesCompanyRoles), so a route with no
// scope check could read or write a company the caller cannot reach (T-113, T-130).
//
// A route is every `app|router|xRouter.<verb>("<path with :companyId or /companies/:id>", ...)`
// registration, whatever middleware it uses. Its span runs to the next route registration and
// includes the handler body. The route is accepted when the span (or the body of a handler it
// names, defined in the same file or in a relative import under server/routes, two levels deep)
// names one of:
//   - the shared checks: hasCompanyAccess, assertCompanyReachable, requireReportCompanyScope,
//     requireCompanyScope (and its FromQuery / FromBody forms), requireScopedCompanyPermission,
//     requireCompanyAccess (server/middleware/auth.ts, calls hasCompanyAccess), assertReportAccess
//     (server/reporting/http.ts, calls hasCompanyAccess, 404), assertPayrollAccess
//     (services/payroll/context.ts, hasCompanyAccess, 404), assertDirectCompanyPermission
//     (companyRolePolicy.ts, membership then hasCompanyAccess, 404), and the firm client checks
//     accessibleClientIdsFor / resolveAccessibleClientIds / canAccessFirmClient / getAccessibleCompanyIds (rbac.ts: firm-accessible client ids);
//   - a file-local helper from LOCAL_HELPERS, but only in a file that defines that helper with a
//     body that itself contains a shared check (or a helper already accepted). Each name was read
//     and confirmed to check membership of the company:
//       assertAccess, assertCompanyAccess, requireAccess, requireCompanyAccess, requireCloseRole,
//       requireMember, requireCalendarAccess, access, companyAccess, companyParam,
//       statementAccess, authorizeEvidenceCenter, authorizeUnlock, doUnlock, ownedConnection
//         -> call storage.hasCompanyAccess / assertCompanyReachable (403 or 404 on no access)
//       requireWorkpaperAccess, requireCompanyWorkpaperAccess, requireClient,
//       requireAccessibleClient -> firm/workpaper variants over the firm client checks above
//   assertCompanyPermission (vat.routes.ts), assertCanWrite (exchange-rates) and
//   requireCompanyParam (growth-internal) are deliberately NOT accepted: they skip admin/firm
//   roles or only check a role / that the company exists, not membership.
//
// Counting is per route, not per file: the baseline records each route as "VERB path" under its
// file, so fixing one route while adding another is a regression (the new route is not in the
// baseline) and cannot net to zero. Today's routes live in
// scripts/guard-baselines/company-scope.json. When you fix one, run
// `node scripts/check-company-scope.mjs --update` to ratchet the baseline down. Never raise it.
//
// Usage: node scripts/check-company-scope.mjs [--root dir] [--baseline file] [--update] [--json]

import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { existsSync, readFileSync } from "node:fs";
import {
  parseArgs,
  walk,
  loadBaseline,
  compare,
  writeBaseline,
} from "./guard-baselines/guard-lib.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const ROUTE_START = /\b(?:router|app|\w+Router)\s*\.\s*(?:get|post|put|patch|delete|all)\s*\(/g;
const ROUTE_COMPANY =
  /\b(?:router|app|\w+Router)\s*\.\s*(get|post|put|patch|delete|all)\s*\(\s*(["'`])([^"'`]*(?::companyId|\/companies\/:id)\b[^"'`]*)\2/g;
const SHARED =
  /\b(?:hasCompanyAccess|assertCompanyReachable|requireReportCompanyScope|requireCompanyScope(?:FromQuery|FromBody)?|requireScopedCompanyPermission|requireCompanyAccess|assertReportAccess|assertPayrollAccess|assertDirectCompanyPermission|accessibleClientIdsFor|resolveAccessibleClientIds|canAccessFirmClient|getAccessibleCompanyIds)\b/;
export const LOCAL_HELPERS = [
  "assertAccess",
  "assertCompanyAccess",
  "requireAccess",
  "requireCompanyAccess",
  "requireCloseRole",
  "requireWorkpaperAccess",
  "requireCompanyWorkpaperAccess",
  "requireMember",
  "requireCalendarAccess",
  "access",
  "ownedConnection",
  "requireClient",
  "requireAccessibleClient",
  "companyAccess",
  "authorizeEvidenceCenter",
  "companyParam",
  "statementAccess",
  "authorizeUnlock",
  "doUnlock",
];

const DEF_RE =
  /^([ \t]*)(?:export\s+)?(?:async\s+)?function\s+(\w+)|^([ \t]*)(?:export\s+)?const\s+(\w+)\s*=/gm;

/** name -> body text for every function / const definition in `content` (first wins). */
export function definitions(content) {
  const defs = new Map();
  const re = new RegExp(DEF_RE.source, "gm");
  let m;
  while ((m = re.exec(content))) {
    const name = m[2] ?? m[4];
    if (defs.has(name)) continue;
    const indent = m[1] ?? m[3] ?? "";
    const rest = content.slice(m.index + m[0].length, m.index + m[0].length + 200);
    // Only handlers, helpers and middleware lists are definitions worth following; a plain
    // value (`const value = ...`) shares its name with unrelated locals elsewhere in the file.
    const isConst = m[4] !== undefined;
    const isArray = isConst && /^\s*\[/.test(rest);
    // A middleware built by a guard factory (`const companyAccess = requireCompanyAccess("params")`)
    // is a one-statement definition.
    const isFactory = isConst && /^\s*(?:require|assert|ensure)\w*\s*\(/.test(rest);
    if (
      isConst &&
      !isArray &&
      !isFactory &&
      !/^\s*(?:async\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_]\w*\s*=>|asyncHandler\s*\()/.test(rest)
    ) {
      continue;
    }
    if (isFactory) {
      const stop = content.indexOf(";", m.index);
      defs.set(name, content.slice(m.index + m[0].length, stop === -1 ? undefined : stop));
      continue;
    }
    // A definition ends at the first later line that is just a closing brace (bracket for a
    // middleware list) at the same indent.
    const closer = isArray ? String.raw`\]` : String.raw`\}`;
    const close = new RegExp(String.raw`\r?\n${indent}${closer}`, "g");
    close.lastIndex = m.index + m[0].length;
    const end = close.exec(content);
    defs.set(name, content.slice(m.index + m[0].length, end ? end.index : content.length));
  }
  return defs;
}

/** Local helpers of this file that really check company membership (fixpoint over calls). */
export function acceptedHelpers(content, defs = definitions(content)) {
  const ok = new Set();
  let grew = true;
  while (grew) {
    grew = false;
    for (const name of LOCAL_HELPERS) {
      const body = defs.get(name);
      if (body === undefined || ok.has(name)) continue;
      const calls = [...ok].some((h) => new RegExp(`\\b${h}\\s*\\(`).test(body));
      if (SHARED.test(body) || calls) {
        ok.add(name);
        grew = true;
      }
    }
  }
  return ok;
}

function scopedText(text, helpers) {
  if (SHARED.test(text)) return true;
  return helpers.size > 0 && new RegExp(`\\b(?:${[...helpers].join("|")})\\b`).test(text);
}

/** The registration span (route start up to the next route start) that begins at `index`. */
export function spanAt(content, index) {
  const re = new RegExp(ROUTE_START.source, "g");
  re.lastIndex = index + 1;
  const next = re.exec(content);
  return content.slice(index, next ? next.index : content.length);
}

/** Relative imports of `content` as name -> absolute path of the module (extension resolved). */
function relativeImports(content, file) {
  const out = new Map();
  const re = /import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+["'](\.[^"']*)["']/g;
  let m;
  while ((m = re.exec(content))) {
    const base = resolve(dirname(file), m[2]);
    const target = [".ts", ".mts", "/index.ts", ".js", ".mjs"]
      .map((ext) => base + ext)
      .find((p) => existsSync(p));
    if (!target) continue;
    for (const part of m[1].split(",")) {
      const name = part
        .trim()
        .split(/\s+as\s+/)
        .pop();
      if (name) out.set(name, target);
    }
  }
  return out;
}

const moduleCache = new Map();
function loadModule(file) {
  let mod = moduleCache.get(file);
  if (!mod) {
    const content = readFileSync(file, "utf8");
    const defs = definitions(content);
    mod = { file, content, defs, helpers: acceptedHelpers(content, defs) };
    moduleCache.set(file, mod);
  }
  return mod;
}

/**
 * Names that act as a handler or middleware in `text`: a bare argument (`, handler)` or
 * `...guard`) or a call that is handed the request (`resolve(req, res)`). Incidental words
 * (table names, variables) are not followed.
 */
function handlerCandidates(text) {
  const names = new Set();
  for (const m of text.matchAll(/(?:^|[,(]|\.\.\.)\s*([A-Za-z_]\w*)\s*(?=[,)])/g)) names.add(m[1]);
  for (const m of text.matchAll(/\b([A-Za-z_]\w*)\s*\(\s*(?:[^()]*?,\s*)?req\b/g)) names.add(m[1]);
  return names;
}

/** True when `text` (in module `mod`) is scoped directly or through a handler it names. */
export function scopedThroughHandlers(text, mod, depth, seen) {
  if (scopedText(text, mod.helpers)) return true;
  if (depth === 0) return false;
  const imports = mod.file ? relativeImports(mod.content, mod.file) : new Map();
  for (const word of handlerCandidates(text)) {
    const key = `${mod.file}:${word}`;
    if (seen.has(key)) continue;
    const local = mod.defs.get(word);
    if (local !== undefined) {
      seen.add(key);
      if (scopedThroughHandlers(local, mod, depth - 1, seen)) return true;
      continue;
    }
    const target = imports.get(word);
    // Only follow handlers into other route modules, never into middleware or services.
    if (target && target.split(sep).join("/").includes("/routes/")) {
      seen.add(key);
      const other = loadModule(target);
      const body = other.defs.get(word);
      if (body !== undefined && scopedThroughHandlers(body, other, depth - 1, seen)) return true;
    }
  }
  return false;
}

/**
 * Every company route in `content` with no recognised scope check: [{ key, index }].
 * `file` (absolute path) lets handlers imported from other route modules be followed.
 */
export function unscopedRoutes(content, file = null) {
  const defs = definitions(content);
  const mod = { file, content, defs, helpers: acceptedHelpers(content, defs) };
  const out = [];
  const re = new RegExp(ROUTE_COMPANY.source, "g");
  let m;
  while ((m = re.exec(content))) {
    // A route shown inside a doc comment is an example, not a registration.
    const lineStart = content.lastIndexOf("\n", m.index) + 1;
    if (/^\s*(?:\*|\/\/|\/\*)/.test(content.slice(lineStart, m.index + 1))) continue;
    const span = spanAt(content, m.index);
    if (scopedThroughHandlers(span, mod, 2, new Set())) continue;
    out.push({ key: `${m[1].toUpperCase()} ${m[3]}`, index: m.index });
  }
  return out;
}

export function scanRoutes(rootDir, dirs = ["server"]) {
  const files = [];
  for (const d of dirs) walk(join(rootDir, d), files);
  const counts = {};
  const hits = [];
  for (const full of files.sort()) {
    const rel = relative(rootDir, full).split(sep).join("/");
    const content = readFileSync(full, "utf8");
    for (const { key, index } of unscopedRoutes(content, full)) {
      (counts[rel] ??= {})[key] = (counts[rel][key] ?? 0) + 1;
      hits.push({ file: rel, key, line: content.slice(0, index).split("\n").length });
    }
  }
  return { counts, hits };
}

const DESCRIPTION =
  "T-165 ratchet: every route with :companyId or /companies/:id and no recognised company-scope check (shared guard or a verified file-local helper), one entry per route. Baselines may only move down; regenerate with `node scripts/check-company-scope.mjs --update` only after fixing offenders.";

function main() {
  const args = parseArgs(process.argv.slice(2));
  const rootDir = args.root ?? root;
  const baselinePath =
    args.baseline ?? join(root, "scripts", "guard-baselines", "company-scope.json");
  const { counts, hits } = scanRoutes(rootDir);

  if (args.update) {
    writeBaseline(baselinePath, counts, DESCRIPTION);
    console.log(`check-company-scope: baseline updated (${hits.length} recorded route(s)).`);
    return 0;
  }
  const { regressions, improvements } = compare(counts, loadBaseline(baselinePath));
  if (args.json) {
    console.log(JSON.stringify({ ok: regressions.length === 0, regressions, improvements }));
    return regressions.length ? 1 : 0;
  }
  if (regressions.length) {
    console.error(
      "check-company-scope: FAILED, route(s) with no company-scope check beyond the baseline:"
    );
    for (const r of regressions) {
      console.error(`  ${r.file}: ${r.pattern} (${r.baseline} -> ${r.now})`);
      for (const h of hits.filter((x) => x.file === r.file && x.key === r.pattern)) {
        console.error(`      L${h.line}`);
      }
    }
    console.error(
      "  Add requireCompanyScope (404 for a foreign company) or a hasCompanyAccess / assertCompanyReachable check."
    );
    return 1;
  }
  if (improvements.length) {
    console.log(
      `check-company-scope: OK, ${improvements.length} baseline entr(ies) improved; run with --update to ratchet the baseline down.`
    );
  } else {
    console.log(`check-company-scope: OK (${hits.length} baselined route(s), none new).`);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main());
}
