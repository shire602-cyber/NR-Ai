import { describe, expect, it } from "vitest";
import {
  renderVat201Pdf,
  vat201AddressLine,
  VAT201_AUTHORITY,
  VAT201_TITLE,
} from "../../server/services/pdf-vat201.service";

const company = {
  name: "Acme Trading",
  trnVatNumber: "100123456700003",
  addressStreet: "Sheikh Zayed Road",
  addressCity: "Dubai",
  addressCountry: "AE",
};

const ret = {
  periodStart: "2026-04-01",
  periodEnd: "2026-06-30",
  dueDate: "2026-07-28",
  box1bDubaiAmount: 125000,
  box1bDubaiVat: 6250,
  box8TotalAmount: 125000,
  box8TotalVat: 6250,
  box12TotalDueTax: 6250,
  box13RecoverableTax: 0,
  box14PayableTax: 6250,
};

describe("VAT 201 PDF (T-644)", () => {
  it("builds the address from the structured fields (no company.address)", () => {
    expect(vat201AddressLine(company)).toBe("Sheikh Zayed Road, Dubai, United Arab Emirates");
    expect(vat201AddressLine({ name: "X", businessAddress: "PO Box 1" })).toBe("PO Box 1");
    expect(vat201AddressLine({ name: "X" })).toBe("");
  });

  it("carries the Arabic FTA heading as real Arabic text", () => {
    expect(VAT201_AUTHORITY.ar).toBe("الهيئة الاتحادية للضرائب");
    expect(VAT201_TITLE.ar).toMatch(/[؀-ۿ]/);
  });

  it("renders a PDF with the Noto fonts embedded, not Helvetica", async () => {
    const pdf = await renderVat201Pdf(ret, company);
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    const raw = pdf.toString("latin1");
    expect(raw).not.toContain("/Helvetica");
    expect(raw).toMatch(/NotoSansArabic/);
  }, 30_000);
});
