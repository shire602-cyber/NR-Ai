// Period-comparison metric rows for the Reports page (current vs previous range).
// Split from the Reports page comparisonRows memo (R20-09); behaviour unchanged: figures are
// computed first, then the metric rows are emitted in the original order.
import type { ComparisonMetricRow } from "../shared";
import type { ComparisonRowsInput } from "./comparisonRowsInput";
import { computeDocumentComparisonFigures } from "./documentFigures";
import { computeOperationsComparisonFigures } from "./operationsFigures";
import { financialComparisonMetrics } from "./financialMetrics";
import { automationComparisonMetrics } from "./automationMetrics";
import { complianceComparisonMetrics } from "./complianceMetrics";

export type { ComparisonRowsInput } from "./comparisonRowsInput";

export function buildComparisonRows(input: ComparisonRowsInput): ComparisonMetricRow[] {
  const documentScope = { ...input, ...computeDocumentComparisonFigures(input) };
  const scope = { ...documentScope, ...computeOperationsComparisonFigures(documentScope) };
  const rows = [
    ...financialComparisonMetrics(scope),
    ...automationComparisonMetrics(scope),
    ...complianceComparisonMetrics(scope),
  ];
  return applyReportCurrency(rows, input.reportCurrency);
}

// VAT and corporate tax are owed in AED by law, so these rows (and the gap built on them) keep AED.
const AED_ONLY_ROW_IDS = new Set([
  "vat-due",
  "corporate-tax-payable",
  "total-tax-exposure",
  "tax-funding-gap",
]);

// T-489: the figures come from base-currency statements, so money rows carry the report currency.
// Rows are authored as "AED"; "%", "days" and "count" rows are not money and stay as they are.
function applyReportCurrency(
  rows: ComparisonMetricRow[],
  reportCurrency: string | undefined
): ComparisonMetricRow[] {
  if (!reportCurrency || reportCurrency === "AED") return rows;
  return rows.map((row) =>
    row.currency === "AED" && !AED_ONLY_ROW_IDS.has(row.id)
      ? { ...row, currency: reportCurrency }
      : row
  );
}
