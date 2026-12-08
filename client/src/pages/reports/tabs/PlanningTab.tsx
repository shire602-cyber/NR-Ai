// Reports > planning tab.
// Split out of Reports.tsx (W5-A, R20-09); state comes from useReportsPage via context.
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Link } from "wouter";
import { Skeleton } from "@/components/ui/skeleton";
import { T } from "@/components/layout/T";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { Money } from "@/components/ui/money";
import { useReportsPageContext } from "../context";
import { useReportBaseCurrency } from "../useReportBaseCurrency";
import { ReportBasisCaption } from "../ReportBasisCaption";
import { SecondaryQueryError } from "../ReportQueryNotice";
import { formatMessage, useTranslation, translateNow } from "@/lib/i18n";
import { reportDateRange } from "../shared";
import { budgetCategoryLabel } from "@/lib/budget-categories";
import { describeCashForecastText, renderDescriptor } from "@shared/server-copy";

export default function PlanningTab() {
  const {
    hasFocusedReportSelection,
    planningLoading,
    planningReport,
    reportSectionClass,
    secondaryLoadErrors,
  } = useReportsPageContext();
  const baseCurrency = useReportBaseCurrency();
  const { t } = useTranslation();
  const localizeInsight = (text: string) => {
    const d = describeCashForecastText(text);
    return d ? renderDescriptor(d.key, d.params, text, t as Record<string, string>) : text;
  };
  return (
    <>
      <SecondaryQueryError
        error={secondaryLoadErrors.budgetPlans}
        testId="planning-tab-budgets-error"
      />
      <SecondaryQueryError
        error={secondaryLoadErrors.varianceReport}
        testId="planning-tab-variance-error"
      />
      <SecondaryQueryError
        error={secondaryLoadErrors.cashFlowForecast}
        testId="planning-tab-forecast-error"
      />
      <div
        className={reportSectionClass(
          ["budget-actual", "cash-flow-forecast"],
          "grid grid-cols-1 gap-6 md:grid-cols-4"
        )}
      >
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2 gap-2">
            <CardTitle className="text-sm font-medium">
              <T k="reportCenter.budget" />
            </CardTitle>
          </CardHeader>
          <CardContent>
            {planningLoading ? (
              <Skeleton className="h-8 w-32" />
            ) : (
              <div className="tabular-nums text-kpi">
                <Money amount={planningReport.budgetTotal} currency={baseCurrency} />
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2 gap-2">
            <CardTitle className="text-sm font-medium">
              <T k="reportCenter.actual" />
            </CardTitle>
          </CardHeader>
          <CardContent>
            {planningLoading ? (
              <Skeleton className="h-8 w-32" />
            ) : (
              <div className="tabular-nums text-kpi">
                <Money amount={planningReport.actualTotal} currency={baseCurrency} />
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2 gap-2">
            <CardTitle className="text-sm font-medium">
              <T k="reportCenter.variance" />
            </CardTitle>
          </CardHeader>
          <CardContent>
            {planningLoading ? (
              <Skeleton className="h-8 w-32" />
            ) : (
              <div className="space-y-1">
                <div className="tabular-nums text-kpi">
                  <Money amount={planningReport.variance} currency={baseCurrency} />
                </div>
                <Badge variant={planningReport.variance >= 0 ? "success" : "warning"} dot>
                  {planningReport.variance >= 0
                    ? t["reportCenter.underBudget"]
                    : t["reportCenter.overBudget"]}
                </Badge>
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2 gap-2">
            <CardTitle className="text-sm font-medium">
              <T k="reportCenter.projectedCash" />
            </CardTitle>
          </CardHeader>
          <CardContent>
            {planningLoading ? (
              <Skeleton className="h-8 w-32" />
            ) : (
              <div className="space-y-1">
                <div className="tabular-nums text-kpi">
                  <Money amount={planningReport.projectedEndingBalance} currency={baseCurrency} />
                </div>
                <Badge
                  variant={
                    planningReport.cashWarning === translateNow("onTrack")
                      ? "success"
                      : planningReport.cashWarning === translateNow("reportCenter.cashRiskLow")
                        ? "warning"
                        : "danger"
                  }
                  dot
                >
                  {planningReport.cashWarning}
                </Badge>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
        <Card className={reportSectionClass(["budget-actual"])}>
          <CardHeader>
            <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
              <div>
                <CardTitle>
                  <T k="reportCenter.budgetVsActual" />
                </CardTitle>
                <CardDescription>
                  {planningReport.budget
                    ? `${planningReport.budget.name} (${planningReport.budget.fiscalYear})`
                    : t["reportCenter.tabs.createBudget"]}
                </CardDescription>
              </div>
              <Button asChild size="sm" variant="outline">
                <Link href="/budgets">
                  <T k="reportCenter.openBudgets" />
                </Link>
              </Button>
            </div>
          </CardHeader>
          <CardContent>
            {planningLoading ? (
              <Skeleton className="h-64" />
            ) : planningReport.largestVarianceLines.length ? (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>
                      <T k="reportCenter.category" />
                    </TableHead>
                    <TableHead data-numeric>
                      <T k="reportCenter.budget" />
                    </TableHead>
                    <TableHead data-numeric>
                      <T k="reportCenter.actual" />
                    </TableHead>
                    <TableHead data-numeric>
                      <T k="reportCenter.variance" />
                    </TableHead>
                    <TableHead data-numeric>
                      <T k="reportCenter.status" />
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {planningReport.largestVarianceLines.map((line) => (
                    <TableRow key={line.id}>
                      <TableCell className="font-medium">
                        {budgetCategoryLabel(t, line.category)}
                      </TableCell>
                      <TableCell data-numeric>
                        <Money amount={line.totals.budget} currency={baseCurrency} />
                      </TableCell>
                      <TableCell data-numeric>
                        <Money amount={line.totals.actual} currency={baseCurrency} />
                      </TableCell>
                      <TableCell data-numeric className=" font-medium">
                        <Money amount={line.totals.variance} currency={baseCurrency} />
                      </TableCell>
                      <TableCell data-numeric>
                        <Badge variant={line.totals.variance >= 0 ? "success" : "warning"} dot>
                          {line.totals.variance >= 0
                            ? t["reportCenter.tabs.under"]
                            : t["reportCenter.tabs.over"]}
                        </Badge>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            ) : (
              <div className="rounded-md border border-dashed p-8 text-center text-sm text-muted-foreground">
                <T k="reportCenter.noBudgetVarianceDataAvailable" />
              </div>
            )}
          </CardContent>
        </Card>

        <Card className={reportSectionClass(["cash-flow-forecast"])}>
          <ReportBasisCaption reportId="cash-flow-forecast" />
          <CardHeader>
            <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
              <div>
                <CardTitle>
                  <T k="reportCenter.cashFlowForecast" />
                </CardTitle>
                <CardDescription>{t["reportCenter.text.forecastHint"]}</CardDescription>
              </div>
              <Button asChild size="sm" variant="outline">
                <Link href="/cashflow-forecast">
                  <T k="reportCenter.openForecast" />
                </Link>
              </Button>
            </div>
          </CardHeader>
          <CardContent>
            {planningLoading ? (
              <Skeleton className="h-64" />
            ) : planningReport.projections.length ? (
              <div className="max-h-[520px] overflow-auto rounded-md border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>
                        <T k="reportCenter.tabs.week" />
                      </TableHead>
                      <TableHead>
                        <T k="reportCenter.period" />
                      </TableHead>
                      <TableHead data-numeric>
                        <T k="reportCenter.tabs.in" />
                      </TableHead>
                      <TableHead data-numeric>
                        <T k="reportCenter.tabs.out" />
                      </TableHead>
                      <TableHead data-numeric>
                        <T k="reportCenter.balance" />
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {planningReport.projections.map((row) => (
                      <TableRow key={row.week}>
                        <TableCell className="font-medium">
                          {formatMessage(t["reportCenter.text.weekN"], { week: row.week })}
                        </TableCell>
                        <TableCell className="text-muted-foreground">
                          {reportDateRange(row.weekStart, row.weekEnd)}
                        </TableCell>
                        <TableCell data-numeric>
                          <Money amount={row.expectedInflows} currency={baseCurrency} />
                        </TableCell>
                        <TableCell data-numeric>
                          <Money amount={row.expectedOutflows} currency={baseCurrency} />
                        </TableCell>
                        <TableCell data-numeric className=" font-medium">
                          <Money amount={row.projectedBalance} currency={baseCurrency} />
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            ) : (
              <div className="rounded-md border border-dashed p-8 text-center text-sm text-muted-foreground">
                <T k="reportCenter.noCashFlowProjectionDataAvailable" />
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      <Card className={cn(hasFocusedReportSelection && "hidden")}>
        <CardHeader>
          <CardTitle>
            <T k="reportCenter.planningAutomation" />
          </CardTitle>
          <CardDescription>
            <T k="reportCenter.signalsThatShouldDriveAlertsAndFollow" />
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            <div className="rounded-md border p-4">
              <div className="text-xs text-muted-foreground">
                <T k="reportCenter.overBudgetLines" />
              </div>
              <div className="tabular-nums text-2xl font-semibold">
                {planningReport.overBudgetLines}
              </div>
            </div>
            <div className="rounded-md border p-4">
              <div className="text-xs text-muted-foreground">
                <T k="reportCenter.cashMovement" />
              </div>
              <div className="tabular-nums text-2xl font-semibold">
                <Money amount={planningReport.cashMovement} currency={baseCurrency} />
              </div>
            </div>
            <div className="rounded-md border p-4">
              <div className="text-xs text-muted-foreground">
                <T k="reportCenter.forecastInsights" />
              </div>
              <div className="tabular-nums text-2xl font-semibold">
                {planningReport.insights.length}
              </div>
            </div>
          </div>
          {planningReport.insights.length > 0 && (
            <div className="mt-4 space-y-2">
              {planningReport.insights.slice(0, 3).map((insight) => (
                <div key={insight} className="rounded-md border p-3 text-sm">
                  {localizeInsight(insight)}
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </>
  );
}
