/**
 * T-543: customer-visible contact addresses must point at real mailboxes. The ticked.ae website
 * domain has none, so no source file may carry an address on it.
 *
 * Source-inspection test: it reads file text because the literals are scattered across components,
 * routes and locale catalogs, so a render test cannot cover them all. The pattern is built at
 * runtime so this file does not trip itself.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MARKETING_BRAND } from "../../shared/marketing-brand";

const root = path.resolve(__dirname, "../..");
const BAD = new RegExp(["@", "(?:ticked", "\\.", "ae|muhasib)\\b"].join(""), "i");
// Out of scope for T-543 (outbox sender identity).
const EXCLUDED = new Set([path.join("server", "outbox", "providers.ts")]);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "node_modules") continue;
      walk(full, out);
    } else if (/\.(ts|tsx|json)$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

describe("brand mailboxes", () => {
  it("no client or server source carries a dead-domain address", () => {
    const offenders: string[] = [];
    for (const dir of ["client/src", "server"]) {
      for (const file of walk(path.join(root, dir))) {
        const rel = path.relative(root, file);
        if (EXCLUDED.has(rel)) continue;
        const lines = readFileSync(file, "utf8").split(/\r?\n/);
        lines.forEach((line, i) => {
          if (BAD.test(line)) offenders.push(`${rel}:${i + 1}`);
        });
      }
    }
    expect(offenders).toEqual([]);
  });

  it("brand mailboxes live on the real domains", () => {
    expect(MARKETING_BRAND.supportEmail).toMatch(/@helloticked\.com$/);
    expect(MARKETING_BRAND.contactEmail).toMatch(/@helloticked\.com$/);
    expect(MARKETING_BRAND.billingEmail).toMatch(/@helloticked\.com$/);
    expect(MARKETING_BRAND.salesEmail).toMatch(/@jointicked\.com$/);
    expect(MARKETING_BRAND.origin).toBe("https://ticked.ae");
  });
});
