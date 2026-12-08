import { afterEach, describe, expect, it } from "vitest";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { generateInvoicePDF } from "../../server/services/pdf-invoice.service";
import type { Company } from "../../shared/schema";

// T-671: the NRA letterhead invoice used to drop lines that overflowed page one and had no VOID stamp.
const company = {
  id: "nra-issuer-co",
  name: "Najma Al Raeda",
  locale: "en",
  trnVatNumber: null,
} as unknown as Company;

const base = {
  number: "NRA-1",
  customerName: "Acme",
  date: new Date("2026-03-10"),
  currency: "AED",
  subtotal: 6000,
  vatAmount: 0,
  total: 6000,
};

const lines = Array.from({ length: 60 }, (_, i) => ({
  id: `l${i}`,
  description: `ITEM${String(i + 1).padStart(3, "0")} Service number ${i + 1}`,
  quantity: 1,
  unitPrice: 100,
  vatRate: 0,
}));

// pdfjs (not pdftotext) so the page text is the same on every OS.
async function pageTexts(pdf: Buffer): Promise<string[]> {
  const doc = await getDocument({ data: new Uint8Array(pdf) }).promise;
  const out: string[] = [];
  for (let n = 1; n <= doc.numPages; n += 1) {
    const content = await (await doc.getPage(n)).getTextContent();
    out.push(content.items.map((it) => ("str" in it ? it.str : "")).join(" "));
  }
  return out;
}

describe("T-671 NRA invoice template", { timeout: 60_000 }, () => {
  const prior = process.env.NRA_INVOICE_ISSUER_COMPANY_ID;
  afterEach(() => {
    if (prior === undefined) delete process.env.NRA_INVOICE_ISSUER_COMPANY_ID;
    else process.env.NRA_INVOICE_ISSUER_COMPANY_ID = prior;
  });

  it("prints all 60 lines across pages and the total on the last page", async () => {
    process.env.NRA_INVOICE_ISSUER_COMPANY_ID = company.id;
    const pdf = await generateInvoicePDF(
      { ...base, status: "sent" } as never,
      lines as never,
      company
    );
    const pages = await pageTexts(pdf);
    expect(pages.length).toBeGreaterThan(1);
    const text = pages.join(" ");
    for (let i = 1; i <= 60; i += 1) {
      expect(text).toContain(`Service number ${i}`);
    }
    expect(pages[pages.length - 1]).toContain("Total");
  });

  it("stamps a voided invoice VOID on every page, a sent one not", async () => {
    process.env.NRA_INVOICE_ISSUER_COMPANY_ID = company.id;
    const voided = await generateInvoicePDF(
      { ...base, status: "void" } as never,
      lines.slice(0, 3) as never,
      company
    );
    const voidText = (await pageTexts(voided)).join(" ");
    expect(voidText).toContain("VOID");
    const sent = await generateInvoicePDF(
      { ...base, status: "sent" } as never,
      lines.slice(0, 3) as never,
      company
    );
    expect((await pageTexts(sent)).join(" ")).not.toContain("VOID");
  });
});
