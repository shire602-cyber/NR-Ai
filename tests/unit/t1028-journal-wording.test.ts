import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Catalog verification test: inspects the raw EN and AR journal locale files
// directly to catch duplicate JSON keys, verify full EN/AR key parity, check
// Reverse vs Void wording rules, and verify Arabic tanween spelling across the
// entire namespace — checks that cannot be covered by rendering a single screen.

const EN_JOURNAL_PATH = path.resolve(process.cwd(), "client/src/locales/en/journal.json");
const AR_JOURNAL_PATH = path.resolve(process.cwd(), "client/src/locales/ar/journal.json");

const CHANGED_KEYS = [
  "journal.reverseDescription",
  "journal.voidDescription",
  "journal.thisEntryReversed",
  "journal.thisEntryVoided",
] as const;

const ARABIC_LETTER_RE = /[\u0600-\u06FF]/;
const INVALID_TANWEEN_RE = /\u0627\u064B/;

function findDuplicateKeys(rawJson: string): string[] {
  const seen = new Set<string>();
  const duplicates: string[] = [];
  const keyPattern = /^\s*"((?:\\.|[^"\\])+)"\s*:/gm;
  let match: RegExpExecArray | null = keyPattern.exec(rawJson);
  while (match !== null) {
    const key = match[1];
    if (seen.has(key)) {
      duplicates.push(key);
    } else {
      seen.add(key);
    }
    match = keyPattern.exec(rawJson);
  }
  return duplicates;
}

describe("T-1028 journal reverse vs void wording", () => {
  const enRaw = fs.readFileSync(EN_JOURNAL_PATH, "utf8");
  const arRaw = fs.readFileSync(AR_JOURNAL_PATH, "utf8");
  const enCatalog = JSON.parse(enRaw) as Record<string, string>;
  const arCatalog = JSON.parse(arRaw) as Record<string, string>;

  it("parses EN and AR journal.json without duplicate keys", () => {
    expect(findDuplicateKeys(enRaw), "EN journal.json must not contain duplicate keys").toEqual([]);
    expect(findDuplicateKeys(arRaw), "AR journal.json must not contain duplicate keys").toEqual([]);
  });

  it("maintains exact key parity between EN and AR journal.json", () => {
    const enKeys = Object.keys(enCatalog).sort();
    const arKeys = Object.keys(arCatalog).sort();
    expect(arKeys, "AR journal.json must have the exact same keys as EN journal.json").toEqual(
      enKeys
    );
  });

  it("provides non-empty EN strings and Arabic AR strings for every changed key", () => {
    for (const key of CHANGED_KEYS) {
      const enVal = enCatalog[key];
      const arVal = arCatalog[key];

      expect(typeof enVal, `EN ${key} must be a string`).toBe("string");
      expect(enVal.trim().length, `EN ${key} must be non-empty`).toBeGreaterThan(0);

      expect(typeof arVal, `AR ${key} must be a string`).toBe("string");
      expect(arVal.trim().length, `AR ${key} must be non-empty`).toBeGreaterThan(0);
      expect(ARABIC_LETTER_RE.test(arVal), `AR ${key} must contain Arabic letters`).toBe(true);
    }
  });

  it("distinguishes Reverse from Void in EN descriptions and status hints", () => {
    const reverseDesc = enCatalog["journal.reverseDescription"];
    const voidDesc = enCatalog["journal.voidDescription"];
    const entryReversed = enCatalog["journal.thisEntryReversed"];
    const entryVoided = enCatalog["journal.thisEntryVoided"];

    expect(reverseDesc, 'EN reverseDescription must mention "offsets"').toContain("offsets");
    expect(reverseDesc, 'EN reverseDescription must mention "stays posted"').toContain(
      "stays posted"
    );
    expect(reverseDesc, 'EN reverseDescription must not mention "cancel"').not.toMatch(/cancel/i);
    expect(
      reverseDesc,
      'EN reverseDescription must not describe "original date" as the new entry date'
    ).not.toMatch(/original(\s+entry)?\s+date/i);

    expect(voidDesc, 'EN voidDescription must mention "original entry date"').toContain(
      "original entry date"
    );
    expect(voidDesc, 'EN voidDescription must mention "cancels"').toContain("cancels");
    expect(voidDesc, "EN voidDescription must say the entry stays in the ledger").toContain(
      "stays in the ledger"
    );

    expect(entryReversed, 'EN thisEntryReversed must mention "stays posted"').toContain(
      "stays posted"
    );
    expect(entryReversed, 'EN thisEntryReversed must mention "offsets"').toContain("offsets");
    expect(entryReversed, 'EN thisEntryReversed must not mention "cancel"').not.toMatch(/cancel/i);
    expect(
      entryReversed,
      'EN thisEntryReversed must not describe "original date" as the reversal date'
    ).not.toMatch(/original(\s+entry)?\s+date/i);

    expect(entryVoided, 'EN thisEntryVoided must mention "original entry date"').toContain(
      "original entry date"
    );
    expect(entryVoided, 'EN thisEntryVoided must mention "cancelled"').toContain("cancelled");
    expect(entryVoided, "EN thisEntryVoided must say the entry stays in the ledger").toContain(
      "stays in the ledger"
    );
  });

  it("uses fathatan before alif in all AR journal.json values", () => {
    const offendingKeys = Object.entries(arCatalog)
      .filter(([, value]) => INVALID_TANWEEN_RE.test(value))
      .map(([key]) => key);

    expect(
      offendingKeys,
      "AR journal.json must not contain alif followed by fathatan (\\u0627\\u064B)"
    ).toEqual([]);
  });

  it("keeps the Reverse and Void action labels unchanged", () => {
    expect(enCatalog["journal.reverse"], 'EN journal.reverse must stay "Reverse"').toBe("Reverse");
    expect(enCatalog["journal.void"], 'EN journal.void must stay "Void"').toBe("Void");
    expect(arCatalog["journal.reverse"], 'AR journal.reverse must stay "عكس"').toBe("عكس");
    expect(arCatalog["journal.void"], 'AR journal.void must stay "إلغاء"').toBe("إلغاء");
  });
});
