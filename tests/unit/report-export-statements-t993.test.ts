/**
 * T-993: the P&L and Balance Sheet XLSX exports are row for row the on-screen statement. Every
 * figure is the server payload's own (section totals, gross profit, net profit, total liabilities
 * and equity, difference); the export computes nothing.
 */
import { describe, expect, it } from "vitest";
import {
  prepareBalanceSheetForExport,
  prepareProfitLossForExport,
} from "../../client/src/lib/export";

const line = (code: string, name: string, amount: number) => ({
  accountId: `id-${code}`,
  accountCode: code,
  accountName: name,
  accountNameAr: null,
  amount,
});

// The shape of /reports/pl and of /financial-statements/profit-loss `statement`.
const plPayload = {
  reportCurrency: "AED",
  revenue: 1000,
  costOfSales: 400,
  grossProfit: 600,
  operatingExpenses: 150,
  otherIncome: 50,
  otherExpenses: 10,
  totalIncome: 1050,
  totalExpenses: 560,
  netProfit: 490,
  sections: {
    revenue: { total: 1000, lines: [line("4000", "Sales", 1000)] },
    costOfSales: { total: 400, lines: [line("5000", "COGS", 400)] },
    operatingExpenses: { total: 150, lines: [line("6000", "Rent", 150)] },
    otherIncome: { total: 50, lines: [line("4100", "Interest", 50)] },
    otherExpenses: { total: 10, lines: [line("6900", "Fines", 10)] },
    incomeTax: { total: 0, lines: [] },
  },
  // Legacy arrays: revenue includes other income, expenses include cost of sales.
  legacyRevenue: [line("4000", "Sales", 1000), line("4100", "Interest", 50)],
};

describe("T-993 P&L export matches the screen", () => {
  const sheet = prepareProfitLossForExport({
    ...plPayload,
    revenue: plPayload.legacyRevenue,
    expenses: [line("5000", "COGS", 400), line("6000", "Rent", 150), line("6900", "Fines", 10)],
    totalRevenue: 1050,
    totalExpenses: 560,
  });
  const amountOf = (account: string) => sheet.rows.find((r) => r.account === account)?.amount;

  it("Total Revenue is operating revenue, not revenue plus other income", () => {
    expect(amountOf("Total Revenue")).toBe("1000.00");
  });

  it("shows cost of sales, gross profit and other income sections with server figures", () => {
    expect(amountOf("Total Cost of Sales")).toBe("400.00");
    expect(amountOf("GROSS PROFIT")).toBe("600.00");
    expect(amountOf("Total Other Income")).toBe("50.00");
    expect(amountOf("Total Operating Expenses")).toBe("150.00");
    expect(amountOf("Total Other Expenses")).toBe("10.00");
    expect(amountOf("NET PROFIT")).toBe("490.00");
  });

  it("lists each account once, under its own section", () => {
    const codes = sheet.rows.map((r) => r.code).filter(Boolean);
    expect(codes).toEqual(["4000", "5000", "4100", "6000", "6900"]);
  });

  it("omits empty optional sections and leaves a missing total blank rather than computing it", () => {
    expect(sheet.rows.some((r) => r.account === "INCOME TAX")).toBe(false);
    const missing = prepareProfitLossForExport({
      reportCurrency: "AED",
      netProfit: 5,
      sections: { revenue: { lines: [line("4000", "Sales", 5)] } },
    });
    expect(missing.rows.find((r) => r.account === "Total Revenue")?.amount).toBe("");
    expect(missing.rows.find((r) => r.account === "GROSS PROFIT")?.amount).toBe("");
  });
});

describe("T-993 balance sheet export matches the screen", () => {
  const bs = {
    reportCurrency: "AED",
    assets: [line("1000", "Cash", 150)],
    liabilities: [line("2000", "Payables", 50)],
    equity: [line("3000", "Capital", 90)],
    totalAssets: 150,
    totalLiabilities: 50,
    totalEquity: 90,
    totalLiabilitiesAndEquity: 140,
    difference: 10,
  };

  it("adds Total Liabilities and Equity and the difference from the payload", () => {
    const rows = prepareBalanceSheetForExport(bs).rows;
    expect(rows.find((r) => r.account === "Total Liabilities and Equity")?.amount).toBe("140.00");
    expect(rows.find((r) => r.account === "Difference")?.amount).toBe("10.00");
  });

  it("adds neither row when the payload has no such totals", () => {
    const { totalLiabilitiesAndEquity: _a, difference: _b, ...plain } = bs;
    const rows = prepareBalanceSheetForExport(plain).rows;
    expect(rows.some((r) => r.account === "Total Liabilities and Equity")).toBe(false);
    expect(rows.some((r) => r.account === "Difference")).toBe(false);
  });
});
