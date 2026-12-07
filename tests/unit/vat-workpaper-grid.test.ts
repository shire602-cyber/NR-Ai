import { describe, expect, it } from "vitest";

import {
  evaluateAmountStrict,
  normalizeVatRowCategory,
  parseVatPasteRows,
  vat201CopyGroups,
  vatRowCategoryLabel,
  vatRowHasBlockingIssue,
  vatRowImportPayload,
} from "../../client/src/lib/vat-workpaper-grid";

describe("VAT workpaper grid helpers", () => {
  it("parses tab-delimited Excel rows with headers in bookkeeper-friendly names", () => {
    const rows = parseVatPasteRows(
      [
        "invoice number\tdate\tcustomer/vendor\tTRN\temirate\tcategory\ttaxable amount\tVAT amount\tgross amount\tnotes",
        "INV-1001\t2026-05-18\tAcme LLC\t100123456700003\tdubai\tstandard sale\t1,000.00\t50.00\t1,050.00\tMay sale",
      ].join("\n"),
      "sharjah"
    );

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      rowCategory: "standard_sale",
      invoiceNumber: "INV-1001",
      counterpartyName: "Acme LLC",
      emirate: "dubai",
      taxableAmount: 1000,
      vatAmount: 50,
      grossAmount: 1050,
      sourceMethod: "import",
      status: "approved",
    });
  });

  it("parses quoted CSV exports and defaults missing emirate to the active client emirate", () => {
    const rows = parseVatPasteRows(
      [
        "category,invoice no,date,supplier,taxable,vat,gross,notes",
        '"standard expenses",BILL-7,2026-05-01,"Supplier, LLC",2500,125,2625,"Office rent"',
      ].join("\n"),
      "abu_dhabi"
    );

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      rowCategory: "standard_expense",
      invoiceNumber: "BILL-7",
      counterpartyName: "Supplier, LLC",
      emirate: "abu_dhabi",
      taxableAmount: 2500,
      vatAmount: 125,
    });
  });

  it("parses refund-support sheets with Date, Vendor, Sr. Number, and Amount columns", () => {
    const rows = parseVatPasteRows(
      [
        "Date\tVendor\tSr. Number\tAmount",
        "06/12/2025\tABDUL LATIF BROTHERS STORE\t23319\t31030",
      ].join("\n"),
      "dubai"
    );

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      invoiceNumber: "23319",
      documentDate: "2025-12-06",
      counterpartyName: "ABDUL LATIF BROTHERS STORE",
      taxableAmount: 31030,
      emirate: "dubai",
    });
  });

  it("normalizes real VAT workflow labels into supported row categories", () => {
    expect(normalizeVatRowCategory("Reverse charge input")).toBe("reverse_charge_input");
    expect(normalizeVatRowCategory("Import adjustment")).toBe("import_adjustment");
    expect(normalizeVatRowCategory("Zero rated supplies")).toBe("zero_rated_sale");
    expect(vatRowCategoryLabel("tourist_refund")).toBe("Tourist refunds");
  });

  it("exposes copy fields for all major VAT 201 sections", () => {
    const fields = vat201CopyGroups.flatMap((group) => group.fields.map(([key]) => key));

    expect(fields).toContain("box1bDubaiAmount");
    expect(fields).toContain("box2TouristRefundAmount");
    expect(fields).toContain("box6ImportsAmount");
    expect(fields).toContain("box9ExpensesVat");
    expect(fields).toContain("box14PayableTax");
  });

  describe("input validation (T-640)", () => {
    const header = "category	invoice no	taxable amount	VAT amount";

    it("reports a mistyped amount as an error instead of 0, and leaves an empty cell empty", () => {
      expect(evaluateAmountStrict("12O0")).toEqual({ value: null, error: true });
      expect(evaluateAmountStrict("1/0")).toEqual({ value: null, error: true });
      expect(evaluateAmountStrict("")).toEqual({ value: null, error: false });
      expect(evaluateAmountStrict("1,250.50")).toEqual({ value: 1250.5, error: false });
      expect(evaluateAmountStrict("7800+1850")).toEqual({ value: 9650, error: false });
    });

    it("flags a row with a mistyped amount as blocking and never approved", () => {
      const [row] = parseVatPasteRows(
        `${header}
standard sale	INV-1	12O0	60`,
        "dubai"
      );
      expect(row.issues).toEqual([{ field: "taxableAmount", code: "invalid_amount", raw: "12O0" }]);
      expect(row.status).toBe("draft");
      expect(vatRowHasBlockingIssue(row)).toBe(true);
    });

    it("returns null for an unknown category and imports the row as a draft with a warning", () => {
      expect(normalizeVatRowCategory("banana")).toBeNull();
      expect(normalizeVatRowCategory(undefined)).toBeNull();
      const [row] = parseVatPasteRows(
        `${header}
banana	INV-2	1000	50`,
        "dubai"
      );
      expect(row.rowCategory).toBeNull();
      expect(row.status).toBe("draft");
      expect(row.issues).toEqual([{ field: "category", code: "unknown_category", raw: "banana" }]);
      expect(vatRowHasBlockingIssue(row)).toBe(false);
      const payload = vatRowImportPayload(row, "standard_expense");
      expect(payload.rowCategory).toBe("standard_expense");
      expect(payload).not.toHaveProperty("issues");
      expect(payload.status).toBe("draft");
    });

    it("leaves a valid amount and category unchanged and approved", () => {
      const [row] = parseVatPasteRows(
        `${header}
standard sale	INV-3	1,000.00	50`,
        "dubai"
      );
      expect(row).toMatchObject({
        rowCategory: "standard_sale",
        taxableAmount: 1000,
        vatAmount: 50,
        grossAmount: 1050,
        status: "approved",
        issues: [],
      });
    });

    it("treats an empty amount cell as 0 without an issue", () => {
      const [row] = parseVatPasteRows(
        `${header}
standard sale	INV-4	1000	`,
        "dubai"
      );
      expect(row.vatAmount).toBe(0);
      expect(row.issues).toEqual([]);
      expect(row.status).toBe("approved");
    });
  });
});
