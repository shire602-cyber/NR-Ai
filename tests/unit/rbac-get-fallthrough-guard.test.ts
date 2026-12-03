/**
 * T-383: unlisted GET routes default to `reports.read`, which every role (viewer included) holds.
 * T-336 ratchets the mutating routes; this guard covers the READ side for sensitive paths.
 *
 * Every real GET route under /api that (a) resolves to exactly the default `reports.read` because
 * no POLICY_RULES entry matches and (b) has a sensitive word in its path (api-keys, webhooks,
 * secrets, tokens, credentials, backups, audit, security, mfa, sessions, bank-connections,
 * integrations, billing, team, einvoicing) must be listed, with a one-line reason, in
 * scripts/guard-baselines/rbac-get-fallthrough-allow.json. Otherwise add a POLICY_RULES entry.
 * Stale allow entries (route gone or now covered by a rule) also fail, so the list only shrinks.
 *
 * The route walk mirrors tests/unit/rbac-fallthrough-ratchet.test.ts (Express exposes no public
 * route-table API). Path matching only: handler files are not visible in Express's route table.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import express from "express";
import { describe, expect, it } from "vitest";
import { registerRoutes } from "../../server/routes";
import {
  findPolicyRule,
  isPolicyExempt,
  isSignedProviderCallback,
} from "../../server/middleware/companyRolePolicy";

const ALLOW_FILE = join(
  process.cwd(),
  "scripts",
  "guard-baselines",
  "rbac-get-fallthrough-allow.json"
);

const SENSITIVE =
  /api-?keys?|webhook|secret|token|credential|backup|audit|security|mfa|session|bank-connections?|integration|billing|team|einvoic/i;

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

function getRoutes(app: express.Express): string[] {
  const out = new Set<string>();
  const walk = (stack: Layer[], prefix: string) => {
    for (const layer of stack) {
      if (layer.route) {
        const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
        for (const p of paths) {
          if (typeof p !== "string") continue;
          if (layer.route.methods.get) out.add(`GET ${(prefix + p).replace(/\/+/g, "/")}`);
        }
      } else if (layer.name === "router" && layer.handle?.stack) {
        walk(layer.handle.stack, prefix + mountPrefix(layer));
      }
    }
  };
  walk((app as unknown as { _router: { stack: Layer[] } })._router.stack, "");
  return [...out];
}

/** Sensitive-looking GET routes under /api that no POLICY_RULES entry covers (default reports.read). */
export function sensitiveGetFallThroughs(routes: string[]): string[] {
  const out: string[] = [];
  for (const key of routes) {
    const [method, full] = key.split(" ");
    if (method !== "GET" || !full.startsWith("/api/")) continue;
    const path = full.slice("/api".length);
    if (isPolicyExempt(path) || isSignedProviderCallback(method, path)) continue;
    if (findPolicyRule(method, path)) continue;
    if (SENSITIVE.test(path)) out.push(key);
  }
  return out.sort();
}

function check(routes: string[], allow: Record<string, string>) {
  const actual = sensitiveGetFallThroughs(routes);
  return {
    added: actual.filter((r) => !allow[r]),
    stale: Object.keys(allow).filter((r) => !actual.includes(r)),
  };
}

describe("T-383 sensitive GET fall-through guard (synthetic routes)", () => {
  const fake = "GET /api/companies/:companyId/api-keys-export";

  it("fails a sensitive GET with no rule and no allow entry", () => {
    expect(check([fake], {}).added).toEqual([fake]);
  });

  it("passes when the route is allow-listed, and flags the entry once stale", () => {
    expect(check([fake], { [fake]: "reason" })).toEqual({ added: [], stale: [] });
    expect(check([], { [fake]: "reason" }).stale).toEqual([fake]);
  });

  it("ignores non-sensitive GETs, ruled GETs and mutating routes", () => {
    expect(
      sensitiveGetFallThroughs([
        "GET /api/companies/:companyId/widgets",
        "POST /api/companies/:companyId/api-keys-export",
      ])
    ).toEqual([]);
  });
});

describe("T-383 sensitive GET fall-through guard (real routes)", () => {
  it("every sensitive GET on the default reports.read is allow-listed with a reason", async () => {
    const app = express();
    await registerRoutes(app, { retireBankingOnStartup: false });
    const routes = getRoutes(app);
    expect(routes.length).toBeGreaterThan(100); // the walker really saw the route table

    const allow: Record<string, string> = JSON.parse(readFileSync(ALLOW_FILE, "utf8")).routes;
    for (const [route, reason] of Object.entries(allow)) {
      expect(reason.trim().length, `allow entry ${route} needs a reason`).toBeGreaterThan(10);
    }
    const { added, stale } = check(routes, allow);
    expect(
      added,
      "These sensitive GET routes match no POLICY_RULES entry, so every role (viewer included) " +
        "reads them via the default reports.read. Add a rule in server/middleware/companyRolePolicy.ts " +
        "or add the route with a reason to scripts/guard-baselines/rbac-get-fallthrough-allow.json."
    ).toEqual([]);
    expect(
      stale,
      "These allow entries are gone or now covered by a POLICY_RULES entry; remove them."
    ).toEqual([]);
  }, 60_000);
});
