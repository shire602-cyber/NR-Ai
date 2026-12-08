/**
 * T-559: every official address is on ticked.ae (owner decision 2026-12-06). The three .com
 * domains are for cold email only and must not appear in the product, its tests or its docs.
 *
 * Source-inspection test: it reads file text because the literals are scattered across components,
 * routes, locale catalogs, tests and docs, so a render test cannot cover them all. The pattern is
 * built at runtime so this file does not trip itself.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MARKETING_BRAND } from "../../shared/marketing-brand";

const root = path.resolve(__dirname, "../..");
const BAD = new RegExp(["(?:hello|join|try)", "ticked", ".", "com"].join(""), "i");
const SKIP_DIRS = new Set(["node_modules", "dist", ".claude", ".git"]);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|json|mjs|md)$/.test(name)) out.push(full);
  }
  return out;
}

describe("brand mailboxes", () => {
  it("no product, test or doc file names a cold-email domain", () => {
    const offenders: string[] = [];
    const files = ["client/src", "server", "shared", "tests", "docs"].flatMap((d) =>
      walk(path.join(root, d))
    );
    files.push(path.join(root, ".env.example"));
    for (const file of files) {
      const lines = readFileSync(file, "utf8").split(/\r?\n/);
      lines.forEach((line, i) => {
        if (BAD.test(line)) offenders.push(`${path.relative(root, file)}:${i + 1}`);
      });
    }
    expect(offenders).toEqual([]);
  });

  it("official mailboxes are on ticked.ae", () => {
    expect(MARKETING_BRAND.supportEmail).toBe("support@ticked.ae");
    expect(MARKETING_BRAND.contactEmail).toBe("hello@ticked.ae");
    expect(MARKETING_BRAND.legalEmail).toBe("legal@ticked.ae");
    expect(MARKETING_BRAND.privacyEmail).toBe("privacy@ticked.ae");
    expect(MARKETING_BRAND.securityEmail).toBe("security@ticked.ae");
    expect(MARKETING_BRAND.billingEmail).toBe("billing@ticked.ae");
    expect(MARKETING_BRAND.salesEmail).toBe("sales@ticked.ae");
    expect(MARKETING_BRAND.origin).toBe("https://ticked.ae");
  });
});
