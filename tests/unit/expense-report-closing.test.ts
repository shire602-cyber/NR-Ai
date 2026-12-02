import { describe, expect, it } from "vitest";
import {
  excludeClosingEntries,
  isClosingEntry,
} from "../../client/src/pages/reports/model/closingEntries";

type Line = { accountId: string; debit: number; credit: number };
type Entry = { id: string; source?: string | null; memo?: string | null; lines: Line[] };

const expense: Entry = {
  id: "e1",
  source: "manual",
  lines: [
    { accountId: "5000", debit: 100, credit: 0 },
    { accountId: "1000", debit: 0, credit: 100 },
  ],
};
const close: Entry = {
  id: "c1",
  source: "year_end_close",
  lines: [
    { accountId: "5000", debit: 0, credit: 100 },
    { accountId: "3200", debit: 100, credit: 0 },
  ],
};

const netExpense = (entries: Entry[]) =>
  entries
    .flatMap((e) => e.lines)
    .filter((l) => l.accountId === "5000")
    .reduce((sum, l) => sum + l.debit - l.credit, 0);

describe("T-225 expense reports exclude closing entries", () => {
  it("keeps the expense total when a year-end close credits the same account", () => {
    expect(netExpense([expense, close])).toBe(0);
    expect(netExpense(excludeClosingEntries([expense, close]))).toBe(100);
  });

  it("mirrors the server closing definition", () => {
    for (const source of ["year_end_close", "closing", "period_close"]) {
      expect(isClosingEntry({ source })).toBe(true);
    }
    expect(isClosingEntry({ source: "system", memo: "Closing entries for 2025-12" })).toBe(true);
    expect(isClosingEntry({ source: "system", memo: "Accrual" })).toBe(false);
    expect(isClosingEntry({ source: "manual", memo: "Closing entries for 2025" })).toBe(false);
    expect(isClosingEntry({ source: null, memo: null })).toBe(false);
  });
});
