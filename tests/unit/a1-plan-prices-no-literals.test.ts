/**
 * A1: plan prices are admin data (Admin > Pricing, plan_prices), so no price figure may ship in a
 * browser bundle and nothing but the server and tests may read the built-in defaults. Why a
 * source scan and not a behaviour test: the bundle is built from these files, and the only way to
 * prove a figure is absent from every bundled module is to read them. Also pins the one-reader
 * rule: server code reads prices through server/services/billing/plan-prices.ts only.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_PLAN_PRICES_AED } from "../../shared/plan-price-defaults";

const ROOT = path.resolve(__dirname, "../..");

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const rel = (f: string) => path.relative(ROOT, f).split(path.sep).join("/");
const stripComments = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1");
const sources = (dir: string) =>
  walk(path.join(ROOT, dir))
    .filter((f) => /\.(ts|tsx)$/.test(f))
    .map(rel);

const FIGURES = [
  ...Object.values(DEFAULT_PLAN_PRICES_AED).flatMap((v) =>
    typeof v === "number" ? [v] : [v.monthly, v.yearly]
  ),
];

describe("A1 no plan price literal reaches a browser bundle", () => {
  const bundled = [...sources("client/src"), ...sources("shared")].filter(
    (f) => f !== "shared/plan-price-defaults.ts"
  );

  it("no client or shared module imports the default price table", () => {
    const offenders = bundled.filter((f) =>
      /from\s+["'][^"']*plan-price-defaults["']/.test(fs.readFileSync(path.join(ROOT, f), "utf8"))
    );
    expect(offenders).toEqual([]);
  });

  it("no client or shared code assigns a default plan price figure to a price field", () => {
    expect(FIGURES.length).toBeGreaterThanOrEqual(8);
    const figure = FIGURES.map((n) => n.toLocaleString("en-US").replace(",", ",?")).join("|");
    const pattern = new RegExp(
      `\\b(?:monthly|yearly|monthlyPrice|yearlyPrice|price|amount)\\w*\\s*[:=]\\s*(?:${figure})\\b(?!\\.\\d)`,
      "i"
    );
    const offenders: string[] = [];
    for (const f of bundled) {
      const code = stripComments(fs.readFileSync(path.join(ROOT, f), "utf8"));
      for (const line of code.split("\n")) {
        if (pattern.test(line)) offenders.push(`${f}: ${line.trim()}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("shared/plans.ts and the client plan data hold no price constant", () => {
    for (const f of ["shared/plans.ts", "client/src/components/marketing/plans.ts"]) {
      const code = stripComments(fs.readFileSync(path.join(ROOT, f), "utf8"));
      expect(code, f).not.toMatch(/\b(?:55|95|165|680|950|1950|990|499)\b/);
    }
  });
});

describe("A1 prices are read through the one resolver", () => {
  it("only the resolver (and the defaults file) names the default table on the server", () => {
    const users = sources("server").filter((f) =>
      /plan-price-defaults/.test(fs.readFileSync(path.join(ROOT, f), "utf8"))
    );
    expect(users).toEqual(["server/services/billing/plan-prices.ts"]);
  });

  it("the Stripe price map is built in one place (the resolver), not re-read from the environment", () => {
    const offenders = sources("server").filter((f) => {
      if (f === "server/services/billing/plan-prices.ts") return false;
      return /process\.env\[`STRIPE_PRICE_/.test(fs.readFileSync(path.join(ROOT, f), "utf8"));
    });
    expect(offenders).toEqual([]);
  });

  it("the client catalog loader fills the book from the API only", () => {
    const code = fs.readFileSync(path.join(ROOT, "client/src/lib/priceBook.ts"), "utf8");
    expect(code).toContain("/api/billing/plans");
    expect(code).not.toMatch(/from\s+["'][^"']*plan-price-defaults["']/);
  });
});
