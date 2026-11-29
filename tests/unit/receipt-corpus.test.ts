import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseReceiptOcrText } from "../../shared/receipt-ocr-parser";

// A FIXED corpus of receipts with the CORRECT reading of each (tests/fixtures/receipts/corpus.json).
// It was harvested from the review probes of PRs #238, #244, #251, #256 and the pinned rows of
// receipt-total-reading.test.ts, plus generated families (the k27 Net Total family with and without
// decimals, thousands separators, Arabic-Indic digits and an AED prefix; tender-led totals;
// multi-currency grand totals; Change/Refund lines). Expected values are what a person reads off the
// receipt, not what the parser happens to print. The parser is changed against this corpus only: a
// receipt may leave KNOWN_FAILURES, never enter it. Every receipt that is not listed must match
// exactly (subtotal, VAT, total and validation issue codes).

type Corpus = {
  id: string;
  lines: string[];
  expected: { subtotal: number; vat: number; total: number; issues: string[] };
  note: string;
}[];

const corpus: Corpus = JSON.parse(
  readFileSync(new URL("../fixtures/receipts/corpus.json", import.meta.url), "utf8")
);

// Receipts the parser still reads wrongly: id -> why. Remove an id when its receipt starts to match
// (this test fails until you do, so the list only shrinks).
const KNOWN_FAILURE_GROUPS: Record<string, string[]> = {
  "VAT printed on a service-charge line is not added to the VAT total": [
    "h015",
    "h022",
    "h080",
    "h139",
    "h067",
    "h704",
  ],
  "VAT-inclusive wording with no VAT amount: the total is read as VAT": [
    "h047",
    "h048",
    "h276",
    "h277",
    "h285",
    "h288",
    "h289",
    "h295",
    "h296",
    "h311",
    "h312",
  ],
  "Sub-Total / Gross / Taxable / Net-amount style labels are read as the total": [
    "h051",
    "h105",
    "h165",
    "h145",
    "h146",
    "h446",
    "h510",
    "h525",
    "h526",
    "h373",
    "h375",
    "h681",
    "h609",
  ],
  "Several Total lines or a discount: the wrong line is taken as the total": [
    "h106",
    "h166",
    "h138",
    "h167",
    "h453",
    "h236",
    "h308",
    "h187",
    "h188",
    "h191",
    "h687",
  ],
  "No total line and a split or labelled tender without a Net Total: tender or item amount read": [
    "h279",
    "h281",
    "h324",
    "h326",
    "h327",
    "h328",
    "h329",
    "h348",
    "h384",
    "h390",
    "h407",
    "h408",
    "h410",
    "h413",
    "h415",
    "h441",
    "h442",
    "h682",
    "h683",
    "h684",
    "h686",
  ],
  "Net Total equals item + VAT and the tender is above it with no Change line: the tender is read as the total":
    ["h642", "h643"],

  "Arabic number-first or bare-label totals": ["h261", "h543", "h544", "h548"],
  'Item named "with VAT" is read as the VAT line': ["h274", "h275"],
  "VAT rate in brackets is read as the VAT amount": ["h339"],
  "ex. / exc. / ex-VAT / trailing excl. label variants are not net labels": [
    "h745",
    "h746",
    "h747",
    "h748",
    "h749",
    "h750",
    "h751",
    "h752",
    "h793",
    "h794",
    "h795",
    "h796",
    "h809",
    "h810",
    "h811",
    "h812",
  ],
};
const KNOWN_FAILURES = new Map<string, string>(
  Object.entries(KNOWN_FAILURE_GROUPS).flatMap(([reason, ids]) =>
    ids.map((id) => [id, reason] as const)
  )
);

const read = (lines: string[]) => {
  const r = parseReceiptOcrText(lines.join("\n"), { fallbackDate: "2026-01-01" });
  return {
    subtotal: r.subtotal,
    vat: r.vatAmount,
    total: r.total,
    issues: r.validationIssues.map((i) => i.code),
  };
};

describe("receipt corpus", () => {
  it("is a fixed corpus of at least 250 receipts with unique ids", () => {
    expect(corpus.length).toBeGreaterThanOrEqual(250);
    expect(new Set(corpus.map((r) => r.id)).size).toBe(corpus.length);
    for (const id of KNOWN_FAILURES.keys()) expect(corpus.some((r) => r.id === id)).toBe(true);
  });

  it("every receipt reads exactly, except the explicit known failures", () => {
    const unexpectedFailures: string[] = [];
    const nowPassing: string[] = [];
    for (const r of corpus) {
      const got = read(r.lines);
      const ok = JSON.stringify(got) === JSON.stringify(r.expected);
      const known = KNOWN_FAILURES.has(r.id);
      if (!ok && !known) {
        unexpectedFailures.push(
          `${r.id}: expected ${JSON.stringify(r.expected)} got ${JSON.stringify(got)} :: ${r.lines.join(" / ")}`
        );
      }
      if (ok && known) nowPassing.push(r.id);
    }
    expect(unexpectedFailures).toEqual([]);
    // A known failure that now matches must leave the list.
    expect(nowPassing).toEqual([]);
  });
});
