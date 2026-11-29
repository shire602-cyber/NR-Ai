// A1: Free is a real package (shared/plans.ts: 20 accounting invoices a month, e-invoice XML
// preparation included). The catalogs must state it the same way everywhere, in English and Arabic:
// a sentence about the Free package that gives an invoice count gives the one allowance, and no
// sentence tells a customer their workspace locks after the trial. (Before A1 this file banned
// every free-plan sentence.)
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FREE_INVOICES_PER_MONTH } from "../../shared/plans";

const dir = (loc: string) => join(process.cwd(), "client", "src", "locales", loc);

function entries(loc: "en" | "ar"): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const f of readdirSync(dir(loc)).filter((n) => n.endsWith(".json"))) {
    const json = JSON.parse(readFileSync(join(dir(loc), f), "utf8")) as Record<string, string>;
    for (const [k, v] of Object.entries(json)) if (typeof v === "string") out.push([k, v]);
  }
  return out;
}

const ALLOWANCE = String(FREE_INVOICES_PER_MONTH);
const FREE_PACKAGE = { en: /\bFree package\b/i, ar: /الباقة المجانية/ };

describe("Free package copy states one allowance", () => {
  for (const loc of ["en", "ar"] as const) {
    it(`${loc}: a Free-package sentence that counts invoices counts ${ALLOWANCE}`, () => {
      const wrong = entries(loc).filter(([, v]) => {
        if (!FREE_PACKAGE[loc].test(v)) return false;
        const numbers = v.match(/\b\d{1,4}\b/g) ?? [];
        // 14 is the trial length; every other figure beside the Free package must be the allowance.
        return numbers.some((n) => n !== ALLOWANCE && n !== "14");
      });
      expect(wrong.map(([k]) => k)).toEqual([]);
    });

    it(`${loc}: the five Free bullets exist and the second states the allowance`, () => {
      const all = new Map(entries(loc));
      for (let i = 1; i <= 5; i++) expect(all.has(`marketing.prFreeB${i}`)).toBe(true);
      expect(all.get("marketing.prFreeB2")).toContain(ALLOWANCE);
    });
  }

  it("no English sentence tells a customer their workspace locks after the trial", () => {
    const LOCK = /becomes read-only until you activate|workspace is read-only until/i;
    expect(
      entries("en")
        .filter(([, v]) => LOCK.test(v))
        .map(([k]) => k)
    ).toEqual([]);
  });
});
