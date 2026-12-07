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
  gridToAmountRows,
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

  /** T-730: one spreadsheets.get call with includeGridData serves the cell grid; others list sheets. */
  const gridResponse = (rows: unknown[][]) => (req: { includeGridData?: boolean }) =>
    Promise.resolve(
      req.includeGridData
        ? { data: { sheets: [{ data: [{ rowData: rows.map((r) => ({ values: r })) }] }] } }
        : { data: { sheets: [{ properties: { title: "S" } }] } }
    );
  const num = (n: number, shown: string, type = "NUMBER") => ({
    effectiveValue: { numberValue: n },
    formattedValue: shown,
    effectiveFormat: { numberFormat: { type } },
  });
  const str = (v: string) => ({ effectiveValue: { stringValue: v }, formattedValue: v });

  it("rejects percent-formatted amount cells in the expense import", async () => {
    client.sheetGet.mockImplementation(
      gridResponse([
        [str("h")],
        [str("2026-01-05"), str("Shop"), str("d"), str("c"), num(0.05, "5%", "PERCENT"), {}],
      ])
    );
    const r = await importExpensesFromSheet("id");
    expect(r.expenses).toEqual([]);
    expect(r.rejected).toHaveLength(1);
    expect(client.get).not.toHaveBeenCalled();
  });

  it("rejects percent-formatted subtotal cells in the invoice import", async () => {
    client.sheetGet.mockImplementation(
      gridResponse([
        [str("h")],
        [str("INV-1"), str("C"), {}, {}, str("2026-01-01"), {}, num(0.05, "5%", "PERCENT")],
      ])
    );
    const r = await importInvoicesFromSheet("id");
    expect(r.invoices).toEqual([]);
    expect(r.rejected).toHaveLength(1);
  });

  it("T-730: reads values and display text from one spreadsheets.get call", async () => {
    client.sheetGet.mockImplementation(
      gridResponse([
        [str("h")],
        [
          str("2026-01-05"),
          str("Shop"),
          str("d"),
          str("c"),
          num(1234.5, "AED 1,234.50"),
          num(61.73, "61.73"),
        ],
      ])
    );
    const r = await importExpensesFromSheet("id");
    expect(fils(r.expenses[0].amount)).toBe(123450);
    const gridCalls = client.sheetGet.mock.calls.filter(([req]) => req.includeGridData);
    expect(gridCalls).toHaveLength(1);
    expect(client.get).not.toHaveBeenCalled();
  });

  it("T-730: percent flag follows the same cell, even when a row is shorter", () => {
    const grid = {
      rowData: [
        { values: [str("a"), num(0.05, "5%", "PERCENT")] },
        { values: [num(7, "7")] },
        { values: [{}, {}] },
      ],
    };
    expect(gridToAmountRows(grid)).toEqual([["a", "5%"], [7]]);
  });

  it("T-730: dates keep display text, booleans and numbers stay typed", () => {
    const grid = {
      rowData: [
        {
          values: [
            num(46027, "2026-01-05", "DATE"),
            num(1234.5, "1,234.50"),
            { effectiveValue: { boolValue: true }, formattedValue: "TRUE" },
          ],
        },
      ],
    };
    expect(gridToAmountRows(grid)).toEqual([["2026-01-05", 1234.5, true]]);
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
    expect(escapeSheetCell("1234.50")).toBe("1234.50");
    expect(escapeSheetCell("Acme")).toBe("Acme");
    expect(escapeSheetCell("2026-01-05")).toBe("2026-01-05");
    expect(escapeSheetRows([["=1", 2]])).toEqual([["'=1", 2]]);
  });
  it("T-726: keeps leading zeros, fractions and long IDs as text", () => {
    for (const v of ["00123", "1/2", "100123456700003", "007", "TRUE", "1e3", "12-34"]) {
      expect(escapeSheetCell(v)).toBe(`'${v}`);
    }
    expect(escapeSheetRows([["00123", "1/2", 5, "10.00"]])).toEqual([
      ["'00123", "'1/2", 5, "10.00"],
    ]);
  });
});
