#!/usr/bin/env node
// T-131 guard: fail on a NEW company-scoped route (path with :companyId or /companies/:id) that
// is gated by requirePermission alone.
//
// requirePermission and the global company policy let platform admins and every NR firm role
// through with no company check (companyRolePolicy.bypassesCompanyRoles), so a route with no
// scope check could read or write a company the caller cannot reach (T-113, T-130). The baselined
// routes are NOT known holes: each goes through a file-local helper that calls
// storage.hasCompanyAccess. They are simply not scoped by the shared guard, so a foreign company
// answers 403 instead of the 404 of requireCompanyScope; burn them down by switching to it.
// A route is accepted when its
// registration (up to the next route registration, handler body included) names one of
// hasCompanyAccess, requireReportCompanyScope, requireCompanyScope (and its FromQuery / FromBody
// forms) or requireScopedCompanyPermission.
//
// Today's offenders live in scripts/guard-baselines/company-scope.json. When you fix one, run
// `node scripts/check-company-scope.mjs --update` to ratchet the baseline down. Never raise it.
//
// Usage: node scripts/check-company-scope.mjs [--root dir] [--baseline file] [--update] [--json]

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runGuard } from "./guard-baselines/guard-lib.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const ROUTE_START = /\b(?:router|app|\w+Router)\s*\.\s*(?:get|post|put|patch|delete|all)\s*\(/g;
const SCOPED =
  /\b(?:hasCompanyAccess|requireReportCompanyScope|requireCompanyScope(?:FromQuery|FromBody)?|requireScopedCompanyPermission)\b/;

/** The registration span (route start up to the next route start) that begins at `index`. */
function spanAt(content, index) {
  const re = new RegExp(ROUTE_START.source, "g");
  re.lastIndex = index + 1;
  const next = re.exec(content);
  return content.slice(index, next ? next.index : content.length);
}

export const COMPANY_SCOPE_PATTERNS = [
  {
    id: "permission-only-company-route",
    re: /\b(?:router|app|\w+Router)\s*\.\s*(?:get|post|put|patch|delete|all)\s*\(\s*(["'`])[^"'`]*(?::companyId|\/companies\/:id)\b[^"'`]*\1/g,
    accept: (content, m) => {
      const span = spanAt(content, m.index);
      return /\brequirePermission\s*\(/.test(span) && !SCOPED.test(span);
    },
    hint: "company route gated by requirePermission alone; add requireReportCompanyScope / requireCompanyScope or a hasCompanyAccess check (404 for a foreign company)",
  },
];

const code = runGuard({
  name: "check-company-scope",
  argv: process.argv.slice(2),
  defaultRoot: root,
  defaultBaseline: join(root, "scripts", "guard-baselines", "company-scope.json"),
  description:
    "T-131 ratchet: company routes gated by requirePermission alone, not scoped by the shared guard (they check access in a file-local helper and answer 403, not 404). Burn down by switching to requireCompanyScope. Burn down to empty; regenerate with `node scripts/check-company-scope.mjs --update` only after fixing offenders.",
  scanCfg: { dirs: ["server"], patterns: COMPANY_SCOPE_PATTERNS },
});
process.exit(code);
