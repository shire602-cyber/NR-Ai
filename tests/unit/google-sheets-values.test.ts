// T-656/T-657: Google Sheets import amounts parse to integer fils (never silently 0) and
// export cells that could run as formulas are escaped.
import { beforeEach, describe, expect, it, vi } from "vitest";

const client = vi.hoisted(() => ({
  get: vi.fn(),
  sheetGet: vi.fn(),
}));

vi.mock("googleapis", () => ({
  google: {
    auth: {
      OAuth2: class {
        setCredentials() {}
      },
    },
    sheets: () => ({ spreadsheets: { get: client.sheetGet, values: { get: client.get } } }),
  },
  sheets_v4: {},
}));

import {
  escapeSheetCell,
  escapeSheetRows,
  importExpensesFromSheet,
  importInvoicesFromSheet,
  overlayPercentCells,
  parseSheetExpenseRows,
  readFromSheet,
} from "../../server/integrations/googleSheets";
import { parseSheetInvoiceRows } from "../../server/integrations/sheet-invoice-rows";

const row = (amount: unknown, vat: unknown = "") => ["2026-01-05", "Shop", "d", "c", amount, vat];
const fils = (n: number) => Math.round(n * 100);

describe("T-656 expense amount parsing", () => {
  it("parses grouped text '1,234.50' to 123450 fils", () => {
    const { expenses } = parseSheetExpenseRows([row("1,234.50")]);
    expect(fils(expenses[0].amount)).toBe(123450);
  });
  it("parses a numeric cell 1234.5 as 123450 fils", () => {
    const { expenses } = parseSheetExpenseRows([row(1234.5, 61.73)]);
    expect(fils(expenses[0].amount)).toBe(123450);
    expect(fils(expenses[0].vatAmount)).toBe(6173);
  });
  it("rounds raw doubles half-up instead of rejecting them", () => {
    const { expenses, rejected } = parseSheetExpenseRows([row(61.725), row(0.1 + 0.2)]);
    expect(rejected).toEqual([]);
    expect(fils(expenses[0].amount)).toBe(6173);
    expect(fils(expenses[1].amount)).toBe(30);
  });
  it("rejects 'AED 100' instead of reading it as 0", () => {
    const r = parseSheetExpenseRows([row("AED 100")]);
    expect(r.expenses).toEqual([]);
    expect(r.rejected).toEqual([{ rowNumber: 2, error: expect.stringContaining("Amount") }]);
  });
  it("rejects 'abc', empty, zero, bad VAT and VAT above the amount", () => {
    const r = parseSheetExpenseRows([row("abc"), row(""), row(0), row(10, "x"), row(10, 11)]);
    expect(r.expenses).toEqual([]);
    expect(r.rejected.map((x) => x.rowNumber)).toEqual([2, 3, 4, 5, 6]);
  });
  it("skips fully blank rows", () => {
    const r = parseSheetExpenseRows([["", "", "", "", ""]]);
    expect(r).toEqual({ expenses: [], rejected: [] });
  });
});

describe("T-588 invoice rows with raw doubles", () => {
  const inv = (sub: unknown, vat: unknown) => [
    "INV-1",
    "C",
    "",
    "",
    "2026-01-01",
    "",
    sub,
    vat,
    "",
  ];
  it("rounds 61.725 and 0.1+0.2 half-up", () => {
    const r = parseSheetInvoiceRows([inv(1234.5, 61.725), inv(0.1 + 0.2, 0)]);
    expect(r.rejected).toEqual([]);
    expect(r.invoices[0].vatFils).toBe(6173);
    expect(r.invoices[1].subtotalFils).toBe(30);
  });
  it("still rejects text with too many decimals", () => {
    expect(parseSheetInvoiceRows([inv("10.005", 0)]).rejected).toHaveLength(1);
  });
});

describe("T-656 reads", () => {
  beforeEach(() => {
    process.env.GOOGLE_CLIENT_ID = "id";
    process.env.GOOGLE_CLIENT_SECRET = "secret";
    process.env.GOOGLE_REFRESH_TOKEN = "token";
    client.get.mockReset();
    client.sheetGet.mockReset();
    client.sheetGet.mockResolvedValue({ data: { sheets: [{ properties: { title: "S" } }] } });
  });

  it("asks for UNFORMATTED_VALUE with FORMATTED_STRING dates", async () => {
    client.get.mockResolvedValue({ data: { values: [[1]] } });
    await readFromSheet("id", "S!A:H");
    expect(client.get).toHaveBeenCalledWith(
      expect.objectContaining({
        valueRenderOption: "UNFORMATTED_VALUE",
        dateTimeRenderOption: "FORMATTED_STRING",
      })
    );
  });

  it("rejects percent-formatted amount cells in the expense import", async () => {
    client.get.mockImplementation(async (req: { valueRenderOption: string }) => ({
      data: {
        values:
          req.valueRenderOption === "UNFORMATTED_VALUE"
            ? [["h"], ["2026-01-05", "Shop", "d", "c", 0.05, ""]]
            : [["h"], ["2026-01-05", "Shop", "d", "c", "5%", ""]],
      },
    }));
    const r = await importExpensesFromSheet("id");
    expect(r.expenses).toEqual([]);
    expect(r.rejected).toHaveLength(1);
  });

  it("rejects percent-formatted subtotal cells in the invoice import", async () => {
    const head = ["h"];
    const mk = (sub: unknown) => ["INV-1", "C", "", "", "2026-01-01", "", sub, "", ""];
    client.get.mockImplementation(async (req: { valueRenderOption: string }) => ({
      data: {
        values: [head, mk(req.valueRenderOption === "UNFORMATTED_VALUE" ? 0.05 : "5%")],
      },
    }));
    const r = await importInvoicesFromSheet("id");
    expect(r.invoices).toEqual([]);
    expect(r.rejected).toHaveLength(1);
  });

  it("overlay leaves non-percent cells alone", () => {
    expect(overlayPercentCells([[1234.5, "x"]], [["AED 1,234.50", "x"]])).toEqual([[1234.5, "x"]]);
  });
});

describe("T-657 export formula escaping", () => {
  it("prefixes formula-looking text with an apostrophe", () => {
    for (const v of ["=SUM(A1)", "+1", "-x", "@x", "-1+1", "-2*3", "-1e5", "\t=1"]) {
      expect(escapeSheetCell(v)).toBe(`'${v}`);
    }
  });
  it("leaves numbers, normal text and negative decimals unchanged", () => {
    expect(escapeSheetCell(1234.5)).toBe(1234.5);
    expect(escapeSheetCell("-5.00")).toBe("-5.00");
    expect(escapeSheetCell("Acme")).toBe("Acme");
    expect(escapeSheetRows([["=1", 2]])).toEqual([["'=1", 2]]);
  });
});
