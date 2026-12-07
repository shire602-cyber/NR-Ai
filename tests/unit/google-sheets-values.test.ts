// T-656/T-657: Google Sheets import amounts parse to integer fils (never silently 0) and
// export cells that could run as formulas are escaped.
import { describe, expect, it, vi } from "vitest";

vi.mock("googleapis", () => ({ google: {}, sheets_v4: {} }));

import {
  escapeSheetCell,
  escapeSheetRows,
  parseSheetExpenseRows,
} from "../../server/integrations/googleSheets";

const row = (amount: unknown, vat: unknown = "") => ["2026-01-05", "Shop", "d", "c", amount, vat];

describe("T-656 expense amount parsing", () => {
  it("parses grouped text '1,234.50' to 123450 fils", () => {
    const { expenses } = parseSheetExpenseRows([row("1,234.50")]);
    expect(Math.round(expenses[0].amount * 100)).toBe(123450);
  });
  it("parses a numeric cell 1234.5 as 123450 fils", () => {
    const { expenses } = parseSheetExpenseRows([row(1234.5, 61.73)]);
    expect(Math.round(expenses[0].amount * 100)).toBe(123450);
    expect(Math.round(expenses[0].vatAmount * 100)).toBe(6173);
  });
  it("rejects 'AED 100' instead of reading it as 0", () => {
    const r = parseSheetExpenseRows([row("AED 100")]);
    expect(r.expenses).toEqual([]);
    expect(r.rejected).toEqual([{ rowNumber: 2, error: expect.stringContaining("Amount") }]);
  });
  it("rejects 'abc', empty, zero and bad VAT", () => {
    const r = parseSheetExpenseRows([row("abc"), row(""), row(0), row(10, "x")]);
    expect(r.expenses).toEqual([]);
    expect(r.rejected.map((x) => x.rowNumber)).toEqual([2, 3, 4, 5]);
  });
  it("skips fully blank rows", () => {
    const r = parseSheetExpenseRows([["", "", "", "", ""]]);
    expect(r).toEqual({ expenses: [], rejected: [] });
  });
});

describe("T-657 export formula escaping", () => {
  it("prefixes formula-looking text with an apostrophe", () => {
    for (const v of ["=SUM(A1)", "+1", "-x", "@x"]) {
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
