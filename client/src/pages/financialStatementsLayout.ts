/**
 * N5: the P&L expenses card must not repeat cost-of-sales accounts (e.g. 5005/5007) that the
 * statement already shows under Cost of sales. Figures are unchanged; only the row grouping is.
 */
export interface PlLineRef {
  accountId: string;
  accountCode: string;
}

export function operatingExpenseLinesOf<T extends PlLineRef>(
  expenses: T[],
  costOfSalesLines: PlLineRef[] | undefined
): T[] {
  if (!costOfSalesLines || costOfSalesLines.length === 0) return expenses;
  const ids = new Set(costOfSalesLines.map((l) => l.accountId));
  const codes = new Set(costOfSalesLines.map((l) => l.accountCode));
  return expenses.filter((l) => !ids.has(l.accountId) && !codes.has(l.accountCode));
}

/**
 * T-683: the figures the P&L shows, in the statements kernel's order: revenue, cost of sales,
 * gross profit (revenue - cost of sales), other income, operating expenses (everything below
 * gross profit), net profit. `legacyExpenses` is the API's combined total (it includes cost
 * of sales). Legacy figures are used only when the kernel statement is absent. Figures are
 * unchanged; only the row grouping differs.
 */
export interface PlStatementTotals {
  revenue: number;
  costOfSales: number;
  grossProfit: number;
  otherIncome: number;
  netProfit: number;
  /** Server figures; present when the payload carries the sectioned statement. */
  operatingExpenses?: number;
  otherExpenses?: number;
  incomeTaxExpense?: number;
  operatingProfit?: number;
  profitBeforeTax?: number;
  sections?: { operatingExpenses?: { total: number } };
}

export interface PlDisplayTotals {
  revenue: number;
  costOfSales: number;
  grossProfit: number;
  otherIncome: number;
  operatingExpenses: number;
  netProfit: number;
  /**
   * T-1009: true when `operatingExpenses` is the server's sections.operatingExpenses total.
   * False means it is the legacy combined figure (operating + other expenses + income tax),
   * which the screen must label "Total expenses (excl. cost of sales)".
   */
  fromServerSections: boolean;
}

export function plDisplayTotals(
  statement: PlStatementTotals | undefined,
  legacyRevenue: number,
  legacyExpenses: number,
  legacyNet: number
): PlDisplayTotals {
  if (!statement) {
    return {
      revenue: legacyRevenue,
      costOfSales: 0,
      grossProfit: legacyRevenue,
      otherIncome: 0,
      operatingExpenses: legacyExpenses,
      netProfit: legacyNet,
      fromServerSections: false,
    };
  }
  const serverOpex = statement.sections?.operatingExpenses?.total ?? statement.operatingExpenses;
  return {
    revenue: statement.revenue,
    costOfSales: statement.costOfSales,
    grossProfit: statement.grossProfit,
    otherIncome: statement.otherIncome,
    operatingExpenses: serverOpex ?? legacyExpenses - statement.costOfSales,
    netProfit: statement.netProfit,
    fromServerSections: serverOpex !== undefined,
  };
}
