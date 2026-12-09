import { describe, expect, it } from "vitest";
import { parseSheetInvoiceRows } from "../../server/integrations/sheet-invoice-rows";

// Columns: number, customer, email, trn, issue, due, subtotal, vat, total, status, notes
const row = (over: Partial<Record<number, unknown>> = {}): unknown[] => {
  const base: unknown[] = [
    "INV-1",
    "Acme",
    "a@x.ae",
    "",
    "2026-01-05",
    "2026-02-05",
    "100",
    "5",
    "105",
    "draft",
    "",
  ];
  for (const [i, v] of Object.entries(over)) base[Number(i)] = v;
  return base;
};

describe("T-588: Google Sheets invoice import parsing", () => {
  it("imports a 'paid' / 'posted' / 'sent' row as a draft", () => {
    for (const status of ["paid", "posted", "sent"]) {
      const { invoices, rejected } = parseSheetInvoiceRows([row({ 9: status })]);
      expect(rejected).toEqual([]);
      expect(invoices).toHaveLength(1);
      expect(invoices[0].status).toBe("draft");
    }
  });

  it("parses '1,234.50' as 123450 fils (not 1)", () => {
    const { invoices } = parseSheetInvoiceRows([row({ 6: "1,234.50", 7: "61.73", 8: "1,296.23" })]);
    expect(invoices[0].subtotalFils).toBe(123450);
    expect(invoices[0].vatFils).toBe(6173);
    expect(invoices[0].totalFils).toBe(129623);
  });

  it("rejects a row whose stated total does not tie, creating nothing", () => {
    const { invoices, rejected } = parseSheetInvoiceRows([row({ 6: "100", 7: "5", 8: "999" })]);
    expect(invoices).toEqual([]);
    expect(rejected).toEqual([
      { rowNumber: 2, invoiceNumber: "INV-1", error: "Total does not equal subtotal plus VAT" },
    ]);
  });

  it("allows 1 fil tolerance and computes total when blank", () => {
    expect(parseSheetInvoiceRows([row({ 8: "105.01" })]).invoices).toHaveLength(1);
    expect(parseSheetInvoiceRows([row({ 8: "105.02" })]).invoices).toHaveLength(0);
    const { invoices } = parseSheetInvoiceRows([row({ 8: "" })]);
    expect(invoices[0].totalFils).toBe(10500);
  });

  it("rejects non-numeric amounts instead of coercing to zero", () => {
    const { invoices, rejected } = parseSheetInvoiceRows([row({ 7: "five" })]);
    expect(invoices).toEqual([]);
    expect(rejected[0].error).toMatch(/VAT/);
  });
});
