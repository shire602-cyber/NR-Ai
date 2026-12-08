// Inputs of the period-comparison metric builder: the hook values the memo depends on.
// Split from the Reports page comparisonRows memo (R20-09); behaviour unchanged.
import type {
  ActivityLogReportRow,
  BankComparisonAggregate,
  CashFlowProjection,
  CashFlowStatementRow,
  ComparisonRange,
  ExpenseClaimReportRow,
  FixedAssetValuationRow,
  InventoryMovementReportRow,
  InvoiceReportRow,
  JournalEntryReportRow,
  MonthEndChecklistItem,
  PayrollRunReportRow,
  ReceiptReportRow,
  VarianceLine,
  VendorBillReportRow,
} from "../shared";

/**
 * One field per comparisonRows memo dependency. Member paths keep their shape, so the
 * builder reads exactly the values the memo tracks.
 */
export interface ComparisonRowsInput {
  /** Report (base) currency of the statements; money rows are labelled with it (default AED). */
  reportCurrency?: string;
  /** comparisonCurrentProfitLoss?.netProfit, comparisonCurrentProfitLoss?.totalExpenses, comparisonCurrentProfitLoss?.totalRevenue */
  comparisonCurrentProfitLoss: {
    netProfit: number | undefined;
    totalExpenses: number | undefined;
    totalRevenue: number | undefined;
  };
  /** comparisonCurrentBalanceSheet?.totalAssets, comparisonCurrentBalanceSheet?.totalEquity, comparisonCurrentBalanceSheet?.totalLiabilities */
  comparisonCurrentBalanceSheet: {
    totalAssets: number | undefined;
    totalEquity: number | undefined;
    totalLiabilities: number | undefined;
  };
  /** comparisonCurrentCostCenterProfitability?.totals?.netIncome, comparisonCurrentCostCenterProfitability?.totals?.totalExpenses */
  comparisonCurrentCostCenterProfitability: {
    totals: {
      netIncome: number | undefined;
      totalExpenses: number | undefined;
    };
  };
  /** comparisonCurrentRange */
  comparisonCurrentRange: ComparisonRange;
  /** comparisonCurrentSalesProductService?.totals?.topProductServiceShare */
  comparisonCurrentSalesProductService: {
    totals: {
      topProductServiceShare: number | undefined;
    };
  };
  /** comparisonCurrentVat?.netVATPayable */
  comparisonCurrentVat: {
    netVATPayable: number | undefined;
  };
  /** comparisonPreviousCostCenterProfitability?.totals?.netIncome, comparisonPreviousCostCenterProfitability?.totals?.totalExpenses */
  comparisonPreviousCostCenterProfitability: {
    totals: {
      netIncome: number | undefined;
      totalExpenses: number | undefined;
    };
  };
  /** comparisonPreviousCorporateTaxEstimate?.taxPayable */
  comparisonPreviousCorporateTaxEstimate: {
    taxPayable: number | undefined;
  };
  /** comparisonPreviousProfitLoss?.netProfit, comparisonPreviousProfitLoss?.totalExpenses, comparisonPreviousProfitLoss?.totalRevenue */
  comparisonPreviousProfitLoss: {
    netProfit: number | undefined;
    totalExpenses: number | undefined;
    totalRevenue: number | undefined;
  };
  /** comparisonPreviousBalanceSheet?.totalAssets, comparisonPreviousBalanceSheet?.totalEquity, comparisonPreviousBalanceSheet?.totalLiabilities */
  comparisonPreviousBalanceSheet: {
    totalAssets: number | undefined;
    totalEquity: number | undefined;
    totalLiabilities: number | undefined;
  };
  /** comparisonPreviousRange */
  comparisonPreviousRange: ComparisonRange;
  /** comparisonPreviousSalesProductService?.totals?.topProductServiceShare */
  comparisonPreviousSalesProductService: {
    totals: {
      topProductServiceShare: number | undefined;
    };
  };
  /** comparisonPreviousVat?.netVATPayable */
  comparisonPreviousVat: {
    netVATPayable: number | undefined;
  };
  /** consolidatedStatementsReport.currentComparisonExpenses, consolidatedStatementsReport.currentComparisonNetProfit, consolidatedStatementsReport.currentComparisonRevenue, consolidatedStatementsReport.previousExpenses, consolidatedStatementsReport.previousNetProfit, consolidatedStatementsReport.previousRevenue, consolidatedStatementsReport.reviewCount */
  consolidatedStatementsReport: {
    currentComparisonExpenses: number | null;
    currentComparisonNetProfit: number | null;
    currentComparisonRevenue: number | null;
    previousExpenses: number | null;
    previousNetProfit: number | null;
    previousRevenue: number | null;
    reviewCount: number;
    totalsTranslated: boolean;
    currency: string;
  };
  /** serverGroupConsolidation */
  serverGroupConsolidation: {
    groupId: string;
    groupName: string;
    currency: string;
    currentRevenue: number;
    previousRevenue: number;
    currentExpenses: number;
    previousExpenses: number;
    currentNetProfit: number;
    previousNetProfit: number;
    warningCount: number;
  } | null;
  /** activityLogs */
  activityLogs: ActivityLogReportRow[];
  /** bankComparison (per-period SQL aggregate; null while loading or on error) */
  bankComparison: BankComparisonAggregate | null;
  /** cashFlowForecast?.currentBalance, cashFlowForecast?.projections */
  cashFlowForecast: {
    currentBalance: number | undefined;
    projections: CashFlowProjection[] | undefined;
  };
  /** cashFlowStatement */
  cashFlowStatement: CashFlowStatementRow[];
  /** corporateTaxEstimate?.taxPayable */
  corporateTaxEstimate: {
    taxPayable: number | undefined;
  };
  /** T-406: the server refused corporate tax because the base currency is not AED. */
  corporateTaxNotAed: boolean;
  /** depreciationScheduleReport.readyToPostCount, depreciationScheduleReport.reviewCount, depreciationScheduleReport.reviewValueAed */
  depreciationScheduleReport: {
    readyToPostCount: number;
    reviewCount: number;
    reviewValueAed: number;
  };
  /** expenseClaims */
  expenseClaims: ExpenseClaimReportRow[];
  /** fixedAssetRegisterReport.activeRows, fixedAssetRegisterReport.reviewCount, fixedAssetRegisterReport.reviewValueAed */
  fixedAssetRegisterReport: {
    activeRows: FixedAssetValuationRow[];
    reviewCount: number;
    reviewValueAed: number;
  };
  /** fxGainsLosses?.totalUnrealizedGain, fxGainsLosses?.totalUnrealizedLoss */
  fxGainsLosses: {
    totalUnrealizedGain: number | undefined;
    totalUnrealizedLoss: number | undefined;
  };
  /** invoices */
  invoices: InvoiceReportRow[];
  /** inventoryMovements */
  inventoryMovements: InventoryMovementReportRow[];
  /** inventoryValuationReport.activeProductCount, inventoryValuationReport.reviewCount, inventoryValuationReport.reviewValueAed */
  inventoryValuationReport: {
    activeProductCount: number;
    reviewCount: number;
    reviewValueAed: number;
  };
  /** journalEntries */
  journalEntries: JournalEntryReportRow[];
  /** monthEndCloseStatus?.checklist */
  monthEndCloseStatus: {
    checklist: MonthEndChecklistItem[] | undefined;
  };
  /** payrollRuns */
  payrollRuns: PayrollRunReportRow[];
  /** receipts */
  receipts: ReceiptReportRow[];
  /** varianceReport?.varianceLines */
  varianceReport: {
    varianceLines: VarianceLine[] | undefined;
  };
  /** vendorBills */
  vendorBills: VendorBillReportRow[];
}
