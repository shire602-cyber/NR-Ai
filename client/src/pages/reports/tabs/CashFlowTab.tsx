// Reports > cf tab.
// Uses the shared CashFlowStatementView and the Reports page date range.
import { CashFlowStatementView } from "@/components/reports/CashFlowStatementView";
import { isCashFlowEmpty } from "@/components/reports/cashFlowExport";
import { T } from "@/components/layout/T";
import { Card, CardContent } from "@/components/ui/card";
import { formatDateRange } from "@/lib/format-date";
import { useTranslation } from "@/lib/i18n";
import { useReportsPageContext } from "../context";
import { useReportBaseCurrency } from "../useReportBaseCurrency";
import { reportQueryState } from "../model/reportQueryState";
import { ReportBody } from "../ReportQueryNotice";

export default function CashFlowTab() {
  const {
    cashFlowEndDate,
    cashFlowReport,
    cashFlowStartDate,
    cfFetchStatus,
    dateRange,
    reportLoadErrors,
  } = useReportsPageContext();
  const { locale } = useTranslation();
  const baseCurrency = useReportBaseCurrency();
  const state = reportQueryState(cashFlowReport, cfFetchStatus, reportLoadErrors.cf?.error);
  const periodLabel =
    dateRange.from && dateRange.to
      ? formatDateRange(dateRange.from, dateRange.to, locale)
      : formatDateRange(cashFlowStartDate, cashFlowEndDate, locale);

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground" data-testid="cash-flow-period">
        {periodLabel}
      </p>
      <ReportBody
        state={state}
        error={reportLoadErrors.cf}
        testId="report-cf"
        skeletonClassName="h-64"
      >
        {cashFlowReport ? (
          isCashFlowEmpty(cashFlowReport) ? (
            <Card data-testid="cash-flow-empty">
              <CardContent className="p-8 text-center text-sm text-muted-foreground">
                <T k="reportCenter.noCashFlowActivityForPeriod" />
              </CardContent>
            </Card>
          ) : (
            <CashFlowStatementView data={cashFlowReport} currency={baseCurrency} locale={locale} />
          )
        ) : null}
      </ReportBody>
    </div>
  );
}
