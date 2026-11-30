/**
 * A1: the existence and size of the E-invoicing package's internal document limit must not reach
 * any customer. Two checks:
 *  - every locale entry (en and ar, all catalogs) that talks about e-invoicing is free of limit
 *    wording and of the figure;
 *  - the shared and client sources the browser bundles carry no limit wording in code (comments
 *    are stripped first; they never reach a bundle).
 * Why a source scan and not a behaviour test: the bundle is built from these files, and the only
 * way to prove a string is absent from every bundled module is to read them.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../..");
const LEAK = /\bcap\b|\bcaps\b|2,?000|٢[,٬]?٠٠٠|الحد|internal limit|document limit/i;
const EINVOICE_WORDS = /e-?invoic|einvoice|الفوترة الإلكترونية|فاتورة إلكترونية|فواتير إلكترونية/i;

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const stripComments = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1");

describe("A1 the internal e-invoice limit is not visible to customers", () => {
  it("no locale entry about e-invoicing mentions a cap, a limit figure or the Arabic word for limit", () => {
    const offenders: string[] = [];
    for (const lang of ["en", "ar"]) {
      const dir = path.join(ROOT, "client/src/locales", lang);
      for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".json"))) {
        const entries = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")) as Record<
          string,
          string
        >;
        for (const [key, value] of Object.entries(entries)) {
          if (typeof value !== "string") continue;
          if (!EINVOICE_WORDS.test(key) && !EINVOICE_WORDS.test(value)) continue;
          // The FTA late-filing penalty copy has its own, public, statutory ceiling.
          if (/penalty|غرامة/i.test(value)) continue;
          if (LEAK.test(value)) offenders.push(`${lang}/${file} ${key}: ${value}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("the notification copy for the internal review is neutral in the shared (bundled) copy table", () => {
    const src = fs.readFileSync(path.join(ROOT, "shared/server-copy.ts"), "utf8");
    const lines = src.split("\n").filter((l) => /einvoiceReview/.test(l));
    expect(lines.length).toBeGreaterThan(0);
    expect(src).not.toMatch(/einvoice(InboundOverCap|OutboundHeld)/);
  });

  it("no shared or client source carries limit wording in code (every file the browser bundles)", () => {
    const files = [...walk(path.join(ROOT, "shared")), ...walk(path.join(ROOT, "client/src"))]
      .filter((f) => /\.(ts|tsx)$/.test(f))
      .map((f) => path.relative(ROOT, f));
    expect(files.length).toBeGreaterThan(500);
    const offenders: string[] = [];
    for (const rel of files) {
      const code = stripComments(fs.readFileSync(path.join(ROOT, rel), "utf8"));
      for (const line of code.split(String.fromCharCode(10))) {
        // Public FTA penalty ceilings and demo chart data are unrelated to this feature.
        if (/PENALTY|penalty/.test(line)) continue;
        // Identifiers of the limit are never in a bundled file; limit wording is checked on
        // e-invoice lines (unrelated words like caption, ledger-cap and year 2000 stay out of it).
        const identifier =
          /DOCUMENTS_PER_YEAR|EINVOICE_ON_HOLD|einvoice-cap|LIFTED_CAP|INTERNAL_DOCUMENTS/.test(
            line
          );
        const wording = /e-?invoic/i.test(line) && /\bcaps?\b|\b2,?000\b/.test(line);
        if (identifier || wording) {
          offenders.push(`${rel}: ${line.trim()}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("no shared or client file imports anything from server/ (the limit module cannot be bundled)", () => {
    const importer = /(?:from|import)\s*\(?\s*["'](?:\.\.?\/)*(?:server|@server)\//;
    const offenders: string[] = [];
    for (const dir of ["shared", "client/src"]) {
      for (const file of walk(path.join(ROOT, dir)).filter((f) => /\.(ts|tsx)$/.test(f))) {
        const code = stripComments(fs.readFileSync(file, "utf8"));
        if (importer.test(code)) offenders.push(path.relative(ROOT, file));
      }
    }
    expect(offenders).toEqual([]);
  });
});
