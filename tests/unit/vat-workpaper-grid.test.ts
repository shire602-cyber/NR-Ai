import { describe, expect, it } from "vitest";

import {
  evaluateAmountStrict,
  normalizeVatRowCategory,
  parseVatPasteRows,
  vat201CopyGroups,
  vatRowCategoryLabel,
  vatIssueRows,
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
      expect(row.issues).toEqual([
        { field: "taxableAmount", code: "invalid_amount", raw: "12O0", row: 1 },
      ]);
      expect(row.status).toBe("draft");
      expect(vatRowHasBlockingIssue(row)).toBe(true);
      expect(() => vatRowImportPayload(row)).toThrow();
    });

    it("returns null for an unknown category and blocks the row; no category is filled in", () => {
      expect(normalizeVatRowCategory("banana")).toBeNull();
      expect(normalizeVatRowCategory(undefined)).toBeNull();
      const rows = parseVatPasteRows(
        `${header}
standard sale	INV-1	100	5
banana	INV-2	1000	50`,
        "dubai"
      );
      const row = rows[1];
      expect(row.rowCategory).toBeNull();
      expect(row.status).toBe("draft");
      expect(row.issues).toEqual([
        { field: "category", code: "unknown_category", raw: "banana", row: 2 },
      ]);
      expect(vatRowHasBlockingIssue(row)).toBe(true);
      expect(vatIssueRows(rows, "unknown_category")).toEqual([2]);
      expect(() => vatRowImportPayload(row)).toThrow();
      // A clean row converts, without the parse issues.
      const payload = vatRowImportPayload(rows[0]);
      expect(payload.rowCategory).toBe("standard_sale");
      expect(payload).not.toHaveProperty("issues");
    });

    it("uses the form category only when the paste has no category column", () => {
      const noColumn = parseVatPasteRows(
        "invoice no\ttaxable amount\tVAT amount\nINV-5\t1000\t50",
        "dubai",
        { fallbackCategory: "standard_expense" }
      );
      expect(noColumn[0]).toMatchObject({
        rowCategory: "standard_expense",
        status: "approved",
        issues: [],
      });
      // With a category column, an unknown value is still blocked despite the fallback.
      const withColumn = parseVatPasteRows(`${header}\nbanana\tINV-6\t1000\t50`, "dubai", {
        fallbackCategory: "standard_expense",
      });
      expect(withColumn[0].rowCategory).toBeNull();
      expect(vatRowHasBlockingIssue(withColumn[0])).toBe(true);
    });

    it("in a headerless paste, column 1 is the category: unknown text is blocked, empty takes the fallback", () => {
      const opts = { fallbackCategory: "standard_expense" as const };
      const tail = "INV-7\t2026-08-01\tAcme\t\tdubai\t1000\t50";
      for (const text of ["banana", "standrd sale", "zero-rated purchase"]) {
        const [row] = parseVatPasteRows(`${text}\t${tail}`, "dubai", opts);
        expect(row.rowCategory, text).toBeNull();
        expect(row.issues, text).toEqual([
          { field: "category", code: "unknown_category", raw: text, row: 1 },
        ]);
        expect(vatRowHasBlockingIssue(row), text).toBe(true);
      }
      // An empty category cell (quoted CSV keeps the leading empty cell) uses the form category.
      const [empty] = parseVatPasteRows(`" ",INV-8,2026-08-01,Acme,,dubai,1000,50`, "dubai", opts);
      expect(empty).toMatchObject({
        rowCategory: "standard_expense",
        status: "approved",
        issues: [],
      });
      // A recognised category in column 1 still wins over the fallback.
      const [known] = parseVatPasteRows(`standard sale\t${tail}`, "dubai", opts);
      expect(known.rowCategory).toBe("standard_sale");
    });

    it("keeps a leading empty tab cell so columns stay aligned and the fallback applies (T-736)", () => {
      const opts = { fallbackCategory: "standard_expense" as const };
      const text = `\tINV-9\t2026-08-01\tAcme\t100123456700003\tsharjah\t1000\t50\r\n\r\n   \r\n`;
      const rows = parseVatPasteRows(text, "dubai", opts);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        rowCategory: "standard_expense",
        invoiceNumber: "INV-9",
        documentDate: "2026-08-01",
        counterpartyName: "Acme",
        counterpartyTrn: "100123456700003",
        emirate: "sharjah",
        taxableAmount: 1000,
        vatAmount: 50,
        status: "approved",
        issues: [],
      });
      // Without a fallback the empty category is still blocked, never guessed.
      const [blocked] = parseVatPasteRows(text, "dubai");
      expect(blocked.rowCategory).toBeNull();
      expect(blocked.invoiceNumber).toBe("INV-9");
      expect(vatRowHasBlockingIssue(blocked)).toBe(true);
    });

    it("accepts a trailing emirate on an otherwise exact label and still rejects risky text (T-736)", () => {
      expect(normalizeVatRowCategory("Standard-rated expense (Dubai)")).toBe("standard_expense");
      expect(normalizeVatRowCategory("Standard-rated sale (Abu Dhabi)")).toBe("standard_sale");
      // Decision: an explicit rate plus an emirate suffix maps; the emirate adds no ambiguity.
      expect(normalizeVatRowCategory("Zero-rated sale - Sharjah")).toBe("zero_rated_sale");
      expect(normalizeVatRowCategory("Reverse charge (input) - Dubai")).toBe(
        "reverse_charge_input"
      );
      // Only emirates are dropped: other suffix words, typos and negations still block.
      for (const text of [
        "Standard-rated expense (Dubai branch)",
        "Standard-rated expense (non-recoverable)",
        "Standard-rated expense (blocked) Dubai",
        "Standrd sale (Dubai)",
        "Export sales (Dubai)",
        "Zero-rated purchase (Dubai)",
        "Out of scope - Dubai",
        "Dubai",
      ]) {
        expect(normalizeVatRowCategory(text), text).toBeNull();
      }
    });

    it("does not pick a rate for exports without an explicit rate word", () => {
      expect(normalizeVatRowCategory("export sales")).toBeNull();
      expect(normalizeVatRowCategory("exports")).toBeNull();
      expect(normalizeVatRowCategory("zero rated export sales")).toBe("zero_rated_sale");
      expect(normalizeVatRowCategory("standard export sales")).toBe("standard_sale");
      // Exact labels in the Excel export and template still resolve.
      const exported: Record<string, string> = {
        "Standard-rated sale": "standard_sale",
        "Tourist refund": "tourist_refund",
        "Reverse charge (output)": "reverse_charge_output",
        "Zero-rated sale": "zero_rated_sale",
        "Exempt sale": "exempt_sale",
        Import: "import",
        "Import adjustment": "import_adjustment",
        "Standard-rated expense": "standard_expense",
        "Reverse charge (input)": "reverse_charge_input",
        "Manual adjustment": "manual_adjustment",
      };
      for (const [label, value] of Object.entries(exported)) {
        expect(normalizeVatRowCategory(label), label).toBe(value);
      }
    });

    it("does not guess a category from mixed or negated wording", () => {
      for (const text of [
        "zero-rated purchase",
        "exempt purchase",
        "wholesale purchase",
        "non-recoverable expense",
        "blocked expense",
        "out of scope purchase",
      ]) {
        expect(normalizeVatRowCategory(text), text).toBeNull();
      }
      // Exact and clear matches are unchanged.
      expect(normalizeVatRowCategory("standard_expense")).toBe("standard_expense");
      expect(normalizeVatRowCategory("Standard expenses")).toBe("standard_expense");
      expect(normalizeVatRowCategory("Zero rated sales")).toBe("zero_rated_sale");
      expect(normalizeVatRowCategory("Reverse charge input")).toBe("reverse_charge_input");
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

describe("T-735 header after a title block", () => {
  const header = [
    "Invoice No.",
    "Date",
    "Customer / Vendor",
    "TRN",
    "Emirate",
    "Category",
    "Taxable (AED)",
    "VAT (AED)",
    "Adjustment (AED)",
    "Gross (AED)",
    "Status",
  ].join("\t");

  it("finds the header below a title block and reads the AED columns", () => {
    const text = [
      "Ticked - VAT Workpaper",
      "Client\tAcme\tTRN\t100123456700003",
      "Status\tdraft\tGenerated\tnow",
      "",
      header,
      Array(11).fill("Standard-rated sale").join("\t"),
      "INV-1\t2026-08-01\tAcme\t\tDubai\tStandard-rated sale\t1000\t50\t0\t1050\tapproved",
      "INV-2\t2026-08-02\tBeta\t\tDubai\tStandard-rated sale\t500\t25\t0\t525\texcluded",
      "\t\t\t\t\tTotals (approved rows)\t1000\t50\t0\t1050\t",
    ].join("\n");
    const rows = parseVatPasteRows(text, "");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      rowCategory: "standard_sale",
      invoiceNumber: "INV-1",
      taxableAmount: 1000,
      vatAmount: 50,
      grossAmount: 1050,
      status: "approved",
    });
  });

  it("does not take a weak meta line as the header: positional behaviour is unchanged", () => {
    const rows = parseVatPasteRows(
      "Status\tdraft\nstandard sale\tINV-1\t2026-08-01\tAcme\t\tdubai\t1000\t50",
      "dubai"
    );
    expect(rows.some((row) => row.invoiceNumber === "INV-1")).toBe(true);
  });
});
