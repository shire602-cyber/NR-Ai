/**
 * T-336: a mutating /api route that matches no POLICY_RULES entry falls to the default
 * permission documents.write, which the employee role holds. Most of those routes guard
 * themselves inside the handler, but a NEW route that forgets both is silently open to employees.
 *
 * This ratchet registers the real route modules on an Express app, walks Express's own route
 * table (the same introspection tests/db/harness.ts collectRoutes uses; Express exposes no public
 * API for it, so reading `_router.stack` is the only way to see every registered route), asks the
 * policy's own matcher (findPolicyRule) which routes no rule covers, and compares them with
 * scripts/guard-baselines/rbac-fallthrough.json.
 *
 * - A new fall-through route fails the test: add a POLICY_RULES entry (preferred) or consciously
 *   add the route to the baseline.
 * - A baseline entry that is gone or now matched also fails, so the baseline only shrinks.
 *
 * Regenerate the baseline after a deliberate change with:
 *   RBAC_FALLTHROUGH_UPDATE=1 npx vitest run tests/unit/rbac-fallthrough-ratchet.test.ts
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import express from "express";
import { describe, expect, it } from "vitest";
import { registerRoutes } from "../../server/routes";
import {
  findPolicyRule,
  isPolicyExempt,
  isSignedProviderCallback,
} from "../../server/middleware/companyRolePolicy";

const BASELINE_FILE = join(process.cwd(), "scripts", "guard-baselines", "rbac-fallthrough.json");
const MUTATING = ["POST", "PUT", "PATCH", "DELETE"];

type Layer = {
  route?: { path: unknown; methods: Record<string, boolean> };
  name: string;
  handle?: { stack?: Layer[] };
  regexp?: RegExp;
};

function mountPrefix(layer: Layer): string {
  if ((layer.regexp as unknown as { fast_slash?: boolean })?.fast_slash) return "";
  const m = (layer.regexp?.source ?? "")
    .replace(/^\^/, "")
    .replace(/\\\/\?\(\?=\\\/\|\$\)$/, "")
    .replace(/\(\?=\\\/\|\$\)$/, "")
    .replace(/\\\//g, "/");
  return /[()[\]*+?]/.test(m) ? `<regex:${layer.regexp?.source}>` : m;
}

function mutatingRoutes(app: express.Express): string[] {
  const out = new Set<string>();
  const walk = (stack: Layer[], prefix: string) => {
    for (const layer of stack) {
      if (layer.route) {
        const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
        for (const p of paths) {
          if (typeof p !== "string") continue;
          for (const m of Object.keys(layer.route.methods)) {
            const method = m.toUpperCase();
            if (MUTATING.includes(method))
              out.add(`${method} ${(prefix + p).replace(/\/+/g, "/")}`);
          }
        }
      } else if (layer.name === "router" && layer.handle?.stack) {
        walk(layer.handle.stack, prefix + mountPrefix(layer));
      }
    }
  };
  walk((app as unknown as { _router: { stack: Layer[] } })._router.stack, "");
  return [...out];
}

/** Mutating routes under /api that no POLICY_RULES entry covers (they get documents.write). */
function fallThroughRoutes(routes: string[]): string[] {
  const out: string[] = [];
  for (const key of routes) {
    const [method, full] = key.split(" ");
    if (!full.startsWith("/api/")) continue; // the central policy only runs under /api
    const path = full.slice("/api".length);
    if (isPolicyExempt(path) || isSignedProviderCallback(method, path)) continue;
    if (findPolicyRule(method, path)) continue;
    out.push(key);
  }
  return out.sort();
}

describe("T-336 RBAC fall-through ratchet", () => {
  it("only the baselined mutating routes fall through to the default permission", async () => {
    const app = express();
    await registerRoutes(app, { retireBankingOnStartup: false });
    const actual = fallThroughRoutes(mutatingRoutes(app));
    expect(actual.length).toBeGreaterThan(100); // the walker really saw the route table

    if (process.env.RBAC_FALLTHROUGH_UPDATE === "1") {
      writeFileSync(
        BASELINE_FILE,
        JSON.stringify(
          {
            description:
              "T-336 ratchet: mutating /api routes with no POLICY_RULES entry (default documents.write, which employee holds). Baselines may only move down; add a rule in server/middleware/companyRolePolicy.ts instead of adding entries. Regenerate with RBAC_FALLTHROUGH_UPDATE=1 only after removing entries.",
            total: actual.length,
            routes: actual,
          },
          null,
          2
        ) + "\n"
      );
    }
    const baseline: string[] = JSON.parse(readFileSync(BASELINE_FILE, "utf8")).routes;

    const added = actual.filter((r) => !baseline.includes(r));
    const stale = baseline.filter((r) => !actual.includes(r));
    expect(
      added,
      "These mutating routes match no POLICY_RULES entry and would run with the default " +
        "documents.write (held by employees). Add a rule in server/middleware/companyRolePolicy.ts, " +
        "or consciously add the route to scripts/guard-baselines/rbac-fallthrough.json."
    ).toEqual([]);
    expect(
      stale,
      "These baseline entries are gone or now covered by a POLICY_RULES entry. Remove them from " +
        "scripts/guard-baselines/rbac-fallthrough.json (the baseline only shrinks)."
    ).toEqual([]);
    expect(baseline).toEqual([...baseline].sort());
  }, 60_000);
});
