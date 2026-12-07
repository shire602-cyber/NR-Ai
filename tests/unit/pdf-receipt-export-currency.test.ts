import { describe, expect, it } from "vitest";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import {
  receiptTotalsByCurrency,
  renderReceiptsExportPdf,
} from "../../server/services/pdf-receipt.service";
import type { Company } from "../../shared/schema";

// T-672: the receipts PDF export summed AED and USD amounts and printed the result as AED.
const company = { id: "c1", name: "Najma Trading LLC", locale: "en" } as unknown as Company;

const receipt = (id: string, currency: string, amount: number, vatAmount: number) =>
  ({
    id,
    merchant: `Shop ${id}`,
    date: new Date("2026-04-01"),
    category: "Office",
    currency,
    amount,
    vatAmount,
  }) as never;

async function pageTexts(pdf: Buffer): Promise<string> {
  const doc = await getDocument({ data: new Uint8Array(pdf) }).promise;
  const out: string[] = [];
  for (let n = 1; n <= doc.numPages; n += 1) {
    const content = await (await doc.getPage(n)).getTextContent();
    out.push(content.items.map((it) => ("str" in it ? it.str : "")).join(" "));
  }
  return out.join(" ");
}

describe("T-672 receipts export totals", { timeout: 60_000 }, () => {
  it("groups totals per currency in exact fils", () => {
    const totals = receiptTotalsByCurrency([
      receipt("1", "AED", 100.1, 5.01),
      receipt("2", "USD", 50, 2.5),
      receipt("3", "aed", 0.2, 0.01),
    ]);
    expect(totals).toEqual([
      { currency: "AED", vat: 5.02, total: 105.32 },
      { currency: "USD", vat: 2.5, total: 52.5 },
    ]);
  });

  it("prints one total per currency, never a mixed sum as AED", async () => {
    const pdf = await renderReceiptsExportPdf(
      [receipt("1", "AED", 100, 5), receipt("2", "USD", 50, 0)],
      company,
      {}
    );
    const text = await pageTexts(pdf);
    expect(text).toContain("Total (AED)");
    expect(text).toContain("Total (USD)");
    // 105 + 50 = 155 would be the mixed sum printed as AED.
    expect(text).not.toMatch(/155\.00/);
  });

  it("a single-currency export keeps one total in that currency", async () => {
    const pdf = await renderReceiptsExportPdf([receipt("1", "USD", 50, 0)], company, {});
    const text = await pageTexts(pdf);
    expect(text).not.toContain("Total (");
    expect(text).toMatch(/USD|\$/);
  });
});
