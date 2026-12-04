// Cost-center, tax, payroll, inventory, asset, consolidation, close and audit comparison metric rows.
// Split from the Reports page comparisonRows memo (R20-09); behaviour unchanged.
import { ComparisonMetricRow, makeComparisonMetric, ratioPercent } from "../shared";
import type { ComparisonRowsInput } from "./comparisonRowsInput";
import type { ComputeOperationsComparisonFiguresResult } from "./operationsFigures";
import type { ComputeDocumentComparisonFiguresResult } from "./documentFigures";

export function complianceComparisonMetrics({
  comparisonCurrentCostCenterProfitability,
  comparisonCurrentVat,
  comparisonPreviousCorporateTaxEstimate,
  comparisonPreviousCostCenterProfitability,
  comparisonPreviousVat,
  consolidatedMetricSource,
  corporateTaxEstimate,
  corporateTaxNotAed,
  currentAveragePayrollRunValue,
  currentConsolidatedMargin,
  currentDepreciationEstimate,
  currentFxUnrealizedExposure,
  currentHighRiskActivityCount,
  currentHighRiskActivityShare,
  currentInventoryMovementValue,
  currentLedgerActivity,
  currentManualLedgerShare,
  currentMonthEndOpenChecks,
  currentMonthEndReadiness,
  currentPayrollApprovalQueueCount,
  currentPayrollApprovalQueueValue,
  currentPayrollCostPerCoveredEmployee,
  currentPayrollCoveredEmployees,
  currentPayrollDeductionShare,
  currentPayrollExpenseShare,
  currentPayrollReadinessQueueCount,
  currentPayrollReadinessQueueValue,
  currentPayrollRuns,
  currentPayrollValue,
  currentReviewActivityCount,
  currentReviewActivityShare,
  currentRunwayDays,
  currentTaxAdjustedRunwayDays,
  currentTaxExposureRate,
  currentTaxFundingGap,
  currentTaxReserveCoverage,
  currentTotalTaxExposure,
  currentWpsMissingRunCount,
  currentWpsMissingRunValue,
  currentWpsReadyShare,
  depreciationScheduleReport,
  fixedAssetRegisterReport,
  inventoryValuationReport,
  previousAveragePayrollRunValue,
  previousConsolidatedMargin,
  previousDepreciationEstimate,
  previousHighRiskActivityCount,
  previousHighRiskActivityShare,
  previousInventoryMovementValue,
  previousLedgerActivity,
  previousManualLedgerShare,
  previousPayrollApprovalQueueCount,
  previousPayrollApprovalQueueValue,
  previousPayrollCostPerCoveredEmployee,
  previousPayrollCoveredEmployees,
  previousPayrollDeductionShare,
  previousPayrollExpenseShare,
  previousPayrollReadinessQueueCount,
  previousPayrollReadinessQueueValue,
  previousPayrollRuns,
  previousPayrollValue,
  previousReviewActivityCount,
  previousReviewActivityShare,
  previousTaxExposureRate,
  previousTotalTaxExposure,
  previousWpsMissingRunCount,
  previousWpsMissingRunValue,
  previousWpsReadyShare,
}: Pick<
  ComparisonRowsInput &
    ComputeOperationsComparisonFiguresResult &
    ComputeDocumentComparisonFiguresResult,
  | "comparisonCurrentCostCenterProfitability"
  | "comparisonCurrentVat"
  | "comparisonPreviousCorporateTaxEstimate"
  | "comparisonPreviousCostCenterProfitability"
  | "comparisonPreviousVat"
  | "consolidatedMetricSource"
  | "corporateTaxEstimate"
  | "corporateTaxNotAed"
  | "currentAveragePayrollRunValue"
  | "currentConsolidatedMargin"
  | "currentDepreciationEstimate"
  | "currentFxUnrealizedExposure"
  | "currentHighRiskActivityCount"
  | "currentHighRiskActivityShare"
  | "currentInventoryMovementValue"
  | "currentLedgerActivity"
  | "currentManualLedgerShare"
  | "currentMonthEndOpenChecks"
  | "currentMonthEndReadiness"
  | "currentPayrollApprovalQueueCount"
  | "currentPayrollApprovalQueueValue"
  | "currentPayrollCostPerCoveredEmployee"
  | "currentPayrollCoveredEmployees"
  | "currentPayrollDeductionShare"
  | "currentPayrollExpenseShare"
  | "currentPayrollReadinessQueueCount"
  | "currentPayrollReadinessQueueValue"
  | "currentPayrollRuns"
  | "currentPayrollValue"
  | "currentReviewActivityCount"
  | "currentReviewActivityShare"
  | "currentRunwayDays"
  | "currentTaxAdjustedRunwayDays"
  | "currentTaxExposureRate"
  | "currentTaxFundingGap"
  | "currentTaxReserveCoverage"
  | "currentTotalTaxExposure"
  | "currentWpsMissingRunCount"
  | "currentWpsMissingRunValue"
  | "currentWpsReadyShare"
  | "depreciationScheduleReport"
  | "fixedAssetRegisterReport"
  | "inventoryValuationReport"
  | "previousAveragePayrollRunValue"
  | "previousConsolidatedMargin"
  | "previousDepreciationEstimate"
  | "previousHighRiskActivityCount"
  | "previousHighRiskActivityShare"
  | "previousInventoryMovementValue"
  | "previousLedgerActivity"
  | "previousManualLedgerShare"
  | "previousPayrollApprovalQueueCount"
  | "previousPayrollApprovalQueueValue"
  | "previousPayrollCostPerCoveredEmployee"
  | "previousPayrollCoveredEmployees"
  | "previousPayrollDeductionShare"
  | "previousPayrollExpenseShare"
  | "previousPayrollReadinessQueueCount"
  | "previousPayrollReadinessQueueValue"
  | "previousPayrollRuns"
  | "previousPayrollValue"
  | "previousReviewActivityCount"
  | "previousReviewActivityShare"
  | "previousTaxExposureRate"
  | "previousTotalTaxExposure"
  | "previousWpsMissingRunCount"
  | "previousWpsMissingRunValue"
  | "previousWpsReadyShare"
>): ComparisonMetricRow[] {
  return [
    makeComparisonMetric({
      id: "cost-center-net-income",
      label: "Cost center net income",
      current: comparisonCurrentCostCenterProfitability?.totals?.netIncome ?? 0,
      previous: comparisonPreviousCostCenterProfitability?.totals?.netIncome ?? 0,
      currency: "AED",
      signal: "Department profitability",
      favorable: "increase",
      personas: ["owner", "accountant"],
      tab: "expenses",
    }),
    makeComparisonMetric({
      id: "cost-center-expenses",
      label: "Cost center expenses",
      current: comparisonCurrentCostCenterProfitability?.totals?.totalExpenses ?? 0,
      previous: comparisonPreviousCostCenterProfitability?.totals?.totalExpenses ?? 0,
      currency: "AED",
      signal: "Department cost pressure",
      favorable: "decrease",
      personas: ["owner", "accountant"],
      tab: "expenses",
    }),
    makeComparisonMetric({
      id: "vat-due",
      label: "Net VAT due",
      current: comparisonCurrentVat?.netVATPayable ?? 0,
      previous: comparisonPreviousVat?.netVATPayable ?? 0,
      currency: "AED",
      signal: "Tax cash flow",
      favorable: "decrease",
      personas: ["owner", "freelancer", "accountant"],
      tab: "vat",
    }),
    makeComparisonMetric({
      id: "corporate-tax-payable",
      label: "Corporate tax payable",
      current: corporateTaxEstimate?.taxPayable ?? 0,
      previous: comparisonPreviousCorporateTaxEstimate?.taxPayable ?? 0,
      currency: "AED",
      signal: "Tax exposure",
      favorable: "decrease",
      personas: ["owner", "freelancer", "accountant"],
      tab: "tax",
    }),
    makeComparisonMetric({
      id: "total-tax-exposure",
      label: "Total tax exposure",
      current: currentTotalTaxExposure,
      previous: previousTotalTaxExposure,
      currency: "AED",
      signal: "VAT plus corporate tax",
      favorable: "decrease",
      personas: ["owner", "freelancer", "accountant"],
      tab: "tax",
    }),
    makeComparisonMetric({
      id: "tax-exposure-rate",
      label: "Tax exposure rate",
      current: currentTaxExposureRate,
      previous: previousTaxExposureRate,
      currency: "%",
      signal: "Tax load",
      favorable: "decrease",
      personas: ["owner", "freelancer", "accountant"],
      tab: "tax",
    }),
    makeComparisonMetric({
      id: "tax-reserve-coverage",
      label: "Tax reserve coverage",
      current: currentTaxReserveCoverage,
      previous: 100,
      currentLabel: "Current cash",
      previousLabel: "Fully funded",
      currency: "%",
      signal: "Tax cash coverage",
      favorable: "increase",
      personas: ["owner", "freelancer", "accountant"],
      tab: "tax",
    }),
    makeComparisonMetric({
      id: "tax-funding-gap",
      label: "Tax funding gap",
      current: currentTaxFundingGap,
      previous: 0,
      currentLabel: "Current gap",
      previousLabel: "Zero gap",
      currency: "AED",
      signal: "Tax cash gap",
      favorable: "decrease",
      personas: ["owner", "freelancer", "accountant"],
      tab: "tax",
    }),
    makeComparisonMetric({
      id: "tax-adjusted-runway-days",
      label: "Tax-adjusted runway",
      current: currentTaxAdjustedRunwayDays,
      previous: currentRunwayDays,
      currentLabel: "After tax reserve",
      previousLabel: "Before tax reserve",
      currency: "days",
      signal: "Post-tax runway",
      favorable: "increase",
      personas: ["owner", "freelancer", "accountant"],
      tab: "tax",
    }),
    makeComparisonMetric({
      id: "payroll-cost",
      label: "Payroll cost",
      current: currentPayrollValue,
      previous: previousPayrollValue,
      currency: "AED",
      signal: "Payroll movement",
      favorable: "decrease",
      personas: ["owner", "accountant"],
      tab: "payroll",
    }),
    makeComparisonMetric({
      id: "payroll-run-count",
      label: "Payroll run count",
      current: currentPayrollRuns.length,
      previous: previousPayrollRuns.length,
      currency: "count",
      signal: "Payroll run volume",
      favorable: "neutral",
      personas: ["owner", "accountant"],
      tab: "payroll",
    }),
    makeComparisonMetric({
      id: "payroll-deduction-share",
      label: "Payroll deduction share",
      current: currentPayrollDeductionShare,
      previous: previousPayrollDeductionShare,
      currency: "%",
      signal: "Gross-to-net payroll",
      favorable: "neutral",
      personas: ["owner", "accountant"],
      tab: "payroll",
    }),
    makeComparisonMetric({
      id: "average-payroll-run-value",
      label: "Average payroll run value",
      current: currentAveragePayrollRunValue,
      previous: previousAveragePayrollRunValue,
      currency: "AED",
      signal: "Payroll run size",
      favorable: "neutral",
      personas: ["owner", "accountant"],
      tab: "payroll",
    }),
    makeComparisonMetric({
      id: "payroll-covered-employees",
      label: "Payroll covered employees",
      current: currentPayrollCoveredEmployees,
      previous: previousPayrollCoveredEmployees,
      currency: "count",
      signal: "Payroll headcount",
      favorable: "neutral",
      personas: ["owner", "accountant"],
      tab: "payroll",
    }),
    makeComparisonMetric({
      id: "payroll-cost-per-covered-employee",
      label: "Payroll cost per covered employee",
      current: currentPayrollCostPerCoveredEmployee,
      previous: previousPayrollCostPerCoveredEmployee,
      currency: "AED",
      signal: "Payroll unit cost",
      favorable: "neutral",
      personas: ["owner", "accountant"],
      tab: "payroll",
    }),
    makeComparisonMetric({
      id: "payroll-approval-queue-count",
      label: "Payroll approval queue",
      current: currentPayrollApprovalQueueCount,
      previous: previousPayrollApprovalQueueCount,
      currency: "count",
      signal: "Payroll approvals",
      favorable: "decrease",
      personas: ["owner", "accountant"],
      tab: "payroll",
    }),
    makeComparisonMetric({
      id: "payroll-approval-queue-value",
      label: "Payroll approval queue value",
      current: currentPayrollApprovalQueueValue,
      previous: previousPayrollApprovalQueueValue,
      currency: "AED",
      signal: "Payroll approval value",
      favorable: "decrease",
      personas: ["owner", "accountant"],
      tab: "payroll",
    }),
    makeComparisonMetric({
      id: "payroll-readiness-queue-count",
      label: "Payroll readiness queue",
      current: currentPayrollReadinessQueueCount,
      previous: previousPayrollReadinessQueueCount,
      currency: "count",
      signal: "Payroll approvals and WPS",
      favorable: "decrease",
      personas: ["owner", "accountant"],
      tab: "payroll",
    }),
    makeComparisonMetric({
      id: "payroll-readiness-queue-value",
      label: "Payroll readiness queue value",
      current: currentPayrollReadinessQueueValue,
      previous: previousPayrollReadinessQueueValue,
      currency: "AED",
      signal: "Payroll readiness value",
      favorable: "decrease",
      personas: ["owner", "accountant"],
      tab: "payroll",
    }),
    makeComparisonMetric({
      id: "wps-missing-run-count",
      label: "WPS missing run count",
      current: currentWpsMissingRunCount,
      previous: previousWpsMissingRunCount,
      currency: "count",
      signal: "WPS file gap",
      favorable: "decrease",
      personas: ["owner", "accountant"],
      tab: "payroll",
    }),
    makeComparisonMetric({
      id: "wps-missing-run-value",
      label: "WPS missing run value",
      current: currentWpsMissingRunValue,
      previous: previousWpsMissingRunValue,
      currency: "AED",
      signal: "WPS file value gap",
      favorable: "decrease",
      personas: ["owner", "accountant"],
      tab: "payroll",
    }),
    makeComparisonMetric({
      id: "payroll-expense-share",
      label: "Payroll expense share",
      current: currentPayrollExpenseShare,
      previous: previousPayrollExpenseShare,
      currency: "%",
      signal: "Payroll burden",
      favorable: "decrease",
      personas: ["owner", "accountant"],
      tab: "payroll",
    }),
    makeComparisonMetric({
      id: "wps-ready-share",
      label: "WPS ready share",
      current: currentWpsReadyShare,
      previous: previousWpsReadyShare,
      currency: "%",
      signal: "Payroll file readiness",
      favorable: "increase",
      personas: ["owner", "accountant"],
      tab: "payroll",
    }),
    makeComparisonMetric({
      id: "inventory-movement",
      label: "Inventory movement",
      current: currentInventoryMovementValue,
      previous: previousInventoryMovementValue,
      currency: "AED",
      signal: "Stock movement",
      favorable: "neutral",
      personas: ["owner", "accountant"],
      tab: "balances",
    }),
    makeComparisonMetric({
      id: "inventory-review-items",
      label: "Inventory review items",
      current: inventoryValuationReport.reviewCount,
      previous: 0,
      currentLabel: "Review items",
      previousLabel: "Clear baseline",
      currency: "count",
      signal: "Stock review queue",
      favorable: "decrease",
      personas: ["owner", "accountant"],
      tab: "balances",
    }),
    makeComparisonMetric({
      id: "inventory-review-share",
      label: "Inventory review share",
      current: ratioPercent(
        inventoryValuationReport.reviewCount,
        inventoryValuationReport.activeProductCount
      ),
      previous: 0,
      currentLabel: "Review share",
      previousLabel: "Clear baseline",
      currency: "%",
      signal: "Stock review mix",
      favorable: "decrease",
      personas: ["owner", "accountant"],
      tab: "balances",
    }),
    makeComparisonMetric({
      id: "inventory-review-value",
      label: "Inventory review value",
      current: inventoryValuationReport.reviewValueAed,
      previous: 0,
      currentLabel: "Review value",
      previousLabel: "Clear baseline",
      currency: "AED",
      signal: "Stock value at review",
      favorable: "decrease",
      personas: ["owner", "accountant"],
      tab: "balances",
    }),
    makeComparisonMetric({
      id: "fixed-asset-review-items",
      label: "Fixed asset review items",
      current: fixedAssetRegisterReport.reviewCount,
      previous: 0,
      currentLabel: "Review items",
      previousLabel: "Clear baseline",
      currency: "count",
      signal: "Asset review queue",
      favorable: "decrease",
      personas: ["owner", "freelancer", "accountant"],
      tab: "balances",
    }),
    makeComparisonMetric({
      id: "fixed-asset-review-share",
      label: "Fixed asset review share",
      current: ratioPercent(
        fixedAssetRegisterReport.reviewCount,
        fixedAssetRegisterReport.activeRows.length
      ),
      previous: 0,
      currentLabel: "Review share",
      previousLabel: "Clear baseline",
      currency: "%",
      signal: "Asset review mix",
      favorable: "decrease",
      personas: ["owner", "freelancer", "accountant"],
      tab: "balances",
    }),
    makeComparisonMetric({
      id: "fixed-asset-review-value",
      label: "Fixed asset review value",
      current: fixedAssetRegisterReport.reviewValueAed,
      previous: 0,
      currentLabel: "Review value",
      previousLabel: "Clear baseline",
      currency: "AED",
      signal: "Asset value at review",
      favorable: "decrease",
      personas: ["owner", "freelancer", "accountant"],
      tab: "balances",
    }),
    makeComparisonMetric({
      id: "depreciation-review-items",
      label: "Depreciation review items",
      current: depreciationScheduleReport.reviewCount,
      previous: 0,
      currentLabel: "Review items",
      previousLabel: "Clear baseline",
      currency: "count",
      signal: "Depreciation setup queue",
      favorable: "decrease",
      personas: ["freelancer", "accountant"],
      tab: "balances",
    }),
    makeComparisonMetric({
      id: "depreciation-review-value",
      label: "Depreciation review value",
      current: depreciationScheduleReport.reviewValueAed,
      previous: 0,
      currentLabel: "Review value",
      previousLabel: "Clear baseline",
      currency: "AED",
      signal: "Depreciable value at review",
      favorable: "decrease",
      personas: ["freelancer", "accountant"],
      tab: "balances",
    }),
    makeComparisonMetric({
      id: "depreciation-ready-items",
      label: "Depreciation ready items",
      current: depreciationScheduleReport.readyToPostCount,
      previous: 0,
      currentLabel: "Ready items",
      previousLabel: "Clear baseline",
      currency: "count",
      signal: "Depreciation posting queue",
      favorable: "decrease",
      personas: ["freelancer", "accountant"],
      tab: "balances",
    }),
    makeComparisonMetric({
      id: "depreciation-ready-share",
      label: "Depreciation ready share",
      current: ratioPercent(
        depreciationScheduleReport.readyToPostCount,
        depreciationScheduleReport.readyToPostCount + depreciationScheduleReport.reviewCount
      ),
      previous: 100,
      currentLabel: "Ready share",
      previousLabel: "Ready",
      currency: "%",
      signal: "Depreciation readiness",
      favorable: "increase",
      personas: ["freelancer", "accountant"],
      tab: "balances",
    }),
    makeComparisonMetric({
      id: "depreciation-estimate",
      label: "Depreciation estimate",
      current: currentDepreciationEstimate,
      previous: previousDepreciationEstimate,
      currency: "AED",
      signal: "Depreciation schedule",
      favorable: "neutral",
      personas: ["freelancer", "accountant"],
      tab: "balances",
    }),
    makeComparisonMetric({
      id: "consolidated-revenue",
      label: `${consolidatedMetricSource.label} revenue`,
      current: consolidatedMetricSource.currentRevenue,
      previous: consolidatedMetricSource.previousRevenue,
      currency: consolidatedMetricSource.currency,
      signal: "Group revenue",
      favorable: "increase",
      personas: ["accountant"],
      tab: "close",
    }),
    makeComparisonMetric({
      id: "consolidated-expenses",
      label: `${consolidatedMetricSource.label} expenses`,
      current: consolidatedMetricSource.currentExpenses,
      previous: consolidatedMetricSource.previousExpenses,
      currency: consolidatedMetricSource.currency,
      signal: "Group expenses",
      favorable: "decrease",
      personas: ["accountant"],
      tab: "close",
    }),
    makeComparisonMetric({
      id: "consolidated-net-profit",
      label: `${consolidatedMetricSource.label} net profit`,
      current: consolidatedMetricSource.currentNetProfit,
      previous: consolidatedMetricSource.previousNetProfit,
      currency: consolidatedMetricSource.currency,
      signal: "Multi-entity roll-up",
      favorable: "increase",
      personas: ["accountant"],
      tab: "close",
    }),
    makeComparisonMetric({
      id: "consolidated-margin",
      label: `${consolidatedMetricSource.label} margin`,
      current: currentConsolidatedMargin,
      previous: previousConsolidatedMargin,
      currency: "%",
      signal: "Group profitability",
      favorable: "increase",
      personas: ["accountant"],
      tab: "close",
    }),
    makeComparisonMetric({
      id: "consolidation-review-items",
      label: "Consolidation review items",
      current: consolidatedMetricSource.reviewCount,
      previous: 0,
      currentLabel: "Review items",
      previousLabel: "Clear baseline",
      currency: "count",
      signal: "Consolidation review queue",
      favorable: "decrease",
      personas: ["accountant"],
      tab: "close",
    }),
    makeComparisonMetric({
      id: "month-end-open-checks",
      label: "Month-end open checks",
      current: currentMonthEndOpenChecks,
      previous: 0,
      currentLabel: "Open checks",
      previousLabel: "Clear baseline",
      currency: "count",
      signal: "Close checklist",
      favorable: "decrease",
      personas: ["accountant"],
      tab: "close",
    }),
    makeComparisonMetric({
      id: "month-end-readiness",
      label: "Month-end readiness",
      current: currentMonthEndReadiness,
      previous: 100,
      currentLabel: "Checklist",
      previousLabel: "Ready",
      currency: "%",
      signal: "Close readiness",
      favorable: "increase",
      personas: ["accountant"],
      tab: "close",
    }),
    makeComparisonMetric({
      id: "audit-high-risk-event-count",
      label: "Audit high-risk events",
      current: currentHighRiskActivityCount,
      previous: previousHighRiskActivityCount,
      currency: "count",
      signal: "Risky audit activity",
      favorable: "decrease",
      personas: ["accountant"],
      tab: "close",
    }),
    makeComparisonMetric({
      id: "audit-high-risk-event-share",
      label: "Audit high-risk event share",
      current: currentHighRiskActivityShare,
      previous: previousHighRiskActivityShare,
      currency: "%",
      signal: "Risky activity mix",
      favorable: "decrease",
      personas: ["accountant"],
      tab: "close",
    }),
    makeComparisonMetric({
      id: "audit-review-event-count",
      label: "Audit review events",
      current: currentReviewActivityCount,
      previous: previousReviewActivityCount,
      currency: "count",
      signal: "Audit review workload",
      favorable: "decrease",
      personas: ["accountant"],
      tab: "close",
    }),
    makeComparisonMetric({
      id: "audit-review-event-share",
      label: "Audit review event share",
      current: currentReviewActivityShare,
      previous: previousReviewActivityShare,
      currency: "%",
      signal: "Audit review mix",
      favorable: "decrease",
      personas: ["accountant"],
      tab: "close",
    }),
    makeComparisonMetric({
      id: "fx-unrealized-exposure",
      label: "FX unrealized exposure",
      current: currentFxUnrealizedExposure,
      previous: 0,
      currentLabel: "Exposure",
      previousLabel: "Clear baseline",
      currency: "AED",
      signal: "FX exposure at review",
      favorable: "decrease",
      personas: ["accountant"],
      tab: "close",
    }),
    makeComparisonMetric({
      id: "manual-ledger-share",
      label: "Manual ledger share",
      current: currentManualLedgerShare,
      previous: previousManualLedgerShare,
      currency: "%",
      signal: "Manual source coverage",
      favorable: "decrease",
      personas: ["accountant"],
      tab: "ledger",
    }),
    makeComparisonMetric({
      id: "ledger-activity",
      label: "Ledger activity",
      current: currentLedgerActivity,
      previous: previousLedgerActivity,
      currency: "AED",
      signal: "Close activity",
      favorable: "neutral",
      personas: ["accountant"],
      tab: "ledger",
    }),
  ]
    .filter(
      // Withheld (mixed-currency) fallback totals: drop the four total-based consolidated rows.
      (metric) =>
        (!consolidatedMetricSource.withheld || !withheldConsolidatedMetricIds.has(metric.id)) &&
        // T-406: a non-AED base has no corporate tax figure; omit the row rather than show AED 0.
        !(corporateTaxNotAed && metric.id === "corporate-tax-payable")
    )
    .map((metric) =>
      // T-377: with CT excluded the exposure is VAT only; do not label it "VAT plus corporate tax".
      corporateTaxNotAed && metric.id === "total-tax-exposure"
        ? { ...metric, signal: "VAT only", signalField: "signalVatOnly" }
        : metric
    );
}

const withheldConsolidatedMetricIds = new Set([
  "consolidated-revenue",
  "consolidated-expenses",
  "consolidated-net-profit",
  "consolidated-margin",
]);
