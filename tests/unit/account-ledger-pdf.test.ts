import fs from "node:fs";
import path from "node:path";
import jsPDF from "jspdf";
import { describe, expect, it } from "vitest";
import {
  ARABIC_FONT_FAMILY,
  hasArabic,
  ledgerPdfNeedsArabic,
  renderAccountLedgerPdf,
  type LedgerPdfDoc,
  type LedgerPdfEntry,
  type LedgerPdfInput,
} from "../../client/src/pages/account-ledger/pdf";

/** T-678: the ledger PDF drew every description in Helvetica, which has no Arabic glyphs. */

const entry = (over: Partial<LedgerPdfEntry>): LedgerPdfEntry => ({
  date: "2026-03-05",
  entryNumber: "JE-2026-00001",
  debit: 100,
  credit: 0,
  runningBalance: 100,
  description: "Office rent",
  memo: null,
  ...over,
});

const input = (entries: LedgerPdfEntry[]): LedgerPdfInput => ({
  account: { nameEn: "Cash" },
  entries,
  allEntries: entries,
  openingBalance: 0,
  totalDebit: 100,
  totalCredit: 0,
  closingBalance: 100,
});

const text = (e: LedgerPdfEntry) => e.description || e.memo || "";
const opts = { periodLabel: "Period: All time", generatedAt: new Date("2026-03-06T10:00:00Z") };

/** Records, for every drawn string, the font that was active when it was drawn. */
function recordingDoc() {
  const drawn: { text: string; family: string }[] = [];
  const calls: string[] = [];
  let family = "helvetica";
  const doc: LedgerPdfDoc = {
    internal: { pageSize: { getWidth: () => 210 } },
    setFontSize: () => undefined,
    setFillColor: () => undefined,
    setFont: (f) => {
      family = f;
    },
    text: (t) => {
      drawn.push({ text: t, family });
    },
    rect: () => undefined,
    addPage: () => undefined,
    addFileToVFS: (name) => {
      calls.push(`vfs:${name}`);
    },
    addFont: (_file, fam) => {
      calls.push(`font:${fam}`);
    },
  };
  return { doc, drawn, calls };
}

describe("account ledger PDF Arabic font (T-678)", () => {
  it("detects Arabic text", () => {
    expect(hasArabic("إيجار المكتب")).toBe(true);
    expect(hasArabic("Office rent")).toBe(false);
  });

  it("draws Arabic descriptions with the Arabic font and Latin text with Helvetica", () => {
    const ledger = input([entry({ description: "إيجار المكتب لشهر مارس" }), entry({})]);
    expect(ledgerPdfNeedsArabic(ledger, text)).toBe(true);
    const { doc, drawn, calls } = recordingDoc();
    renderAccountLedgerPdf(doc, ledger, text, { ...opts, fontBase64: "AAAA" });

    expect(calls).toEqual(["vfs:NotoSansArabic-Regular.ttf", `font:${ARABIC_FONT_FAMILY}`]);
    const arabic = drawn.find((d) => d.text === "إيجار المكتب لشهر مارس");
    expect(arabic?.family).toBe(ARABIC_FONT_FAMILY);
    expect(drawn.find((d) => d.text === "Office rent")?.family).toBe("helvetica");
    // Nothing with Arabic letters is ever drawn in Helvetica.
    expect(drawn.filter((d) => hasArabic(d.text) && d.family === "helvetica")).toEqual([]);
  });

  it("does not need (or register) the Arabic font for an English ledger", () => {
    const ledger = input([entry({})]);
    expect(ledgerPdfNeedsArabic(ledger, text)).toBe(false);
    const { doc, calls, drawn } = recordingDoc();
    renderAccountLedgerPdf(doc, ledger, text, { ...opts, fontBase64: null });
    expect(calls).toEqual([]);
    expect(drawn.every((d) => d.family === "helvetica")).toBe(true);
  });

  it("builds a real PDF that embeds the Noto Arabic font", () => {
    const ttf = fs.readFileSync(
      path.join(__dirname, "../../client/public/fonts/NotoSansArabic-Regular.ttf")
    );
    const ledger = input([entry({ description: "إيجار المكتب لشهر مارس" })]);
    const doc = new jsPDF();
    renderAccountLedgerPdf(doc as unknown as LedgerPdfDoc, ledger, text, {
      ...opts,
      fontBase64: ttf.toString("base64"),
    });
    const pdf = Buffer.from(doc.output("arraybuffer")).toString("latin1");
    expect(pdf).toContain("NotoSansArabic");
  });
});
