import { operatingExpenseLinesOf, plDisplayTotals } from "./financialStatementsLayout";
import { uaeTodayAsLocalDate } from "@/lib/uae-calendar";
import { uaeToday } from "@shared/uae-date";
import { T } from "@/components/layout/T";
import { PageHeader } from "@/components/ui/page-header";
import { StatementLoadError } from "@/components/reports/StatementLoadError";
import { BooksStatusStrip } from "@/components/reports/BooksStatusStrip";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocation, useSearch } from "wouter";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { DatePicker } from "@/components/ui/date-picker";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Separator } from "@/components/ui/separator";
import { Badge } from "@/components/ui/badge";
import { formatMessage, useTranslation, translateNow } from "@/lib/i18n";
import { useDefaultCompany } from "@/hooks/useDefaultCompany";
import { fiscalYearToDate } from "@/lib/fiscal-year";
import { useToast } from "@/hooks/use-toast";
import {
  exportToExcel,
  prepareBalanceSheetForExport,
  prepareProfitLossForExport,
  type ExportData,
} from "@/lib/export";
import { currentExportLocale } from "@/lib/export-localize";
import { formatCurrency, formatDate } from "@/lib/format";
import { Money } from "@/components/ui/money";
import { moneyCurrencyOf } from "@/components/ui/money-currency";
import { CashBalance } from "@/components/ui/cash-balance";
import {
  BarChart3,
  Scale,
  Banknote,
  CheckCircle2,
  XCircle,
  Search,
  Download,
  Loader2,
} from "lucide-react";

// Types matching server response shapes

interface AccountBreakdown {
  accountId: string;
  accountCode: string;
  accountName: string;
  accountNameAr?: string | null;
  amount: number;
}

interface StatementSection {
  total: number;
  lines: AccountBreakdown[];
}

interface ProfitLossData {
  startDate: string;
  endDate: string;
  revenue: number;
  expenses: number;
  netIncome: number;
  breakdown: {
    revenue: AccountBreakdown[];
    expenses: AccountBreakdown[];
  };
  // Reporting kernel statement (sections, gross profit, comparatives).
  statement?: {
    revenue: number;
    costOfSales: number;
    grossProfit: number;
    otherIncome: number;
    netProfit: number;
    operatingExpenses?: number;
    otherExpenses?: number;
    incomeTaxExpense?: number;
    operatingProfit?: number;
    profitBeforeTax?: number;
    sections: {
      revenue: StatementSection;
      costOfSales: StatementSection;
      otherIncome: StatementSection;
      operatingExpenses?: StatementSection;
      otherExpenses?: StatementSection;
      incomeTax?: StatementSection;
    };
    comparison?: {
      label: string;
      totals: { totalIncome: number; totalExpenses: number; netProfit: number };
    };
  };
}

interface BalanceSheetData {
  warnings?: Array<{ code: string }>;
  asOfDate: string;
  assets: {
    total: number;
    breakdown: AccountBreakdown[];
    current?: StatementSection;
    nonCurrent?: StatementSection;
  };
  liabilities: {
    total: number;
    breakdown: AccountBreakdown[];
    current?: StatementSection;
    nonCurrent?: StatementSection;
  };
  equity: {
    total: number;
    breakdown: AccountBreakdown[];
    capital?: StatementSection;
    retainedEarningsBroughtForward?: number;
    retainedEarningsMovements?: number;
    currentYearEarnings?: number;
  };
  totalLiabilitiesAndEquity: number;
  isBalanced: boolean;
  difference?: number;
  statement?: {
    comparison?: {
      asOf: string;
      totalAssets: number;
      totalLiabilities: number;
      totalEquity: number;
    };
  };
}

interface CashFlowData {
  startDate: string;
  endDate: string;
  operating: { total: number; breakdown: AccountBreakdown[] };
  investing: { total: number; breakdown: AccountBreakdown[] };
  financing: { total: number; breakdown: AccountBreakdown[] };
  /** A3 (C5): effect of exchange-rate changes on cash (IAS 7.28). */
  fxEffect?: { total: number; breakdown: AccountBreakdown[] };
  /** B2 (NC2): investing / financing transactions that used no cash (IAS 7.43). */
  nonCashTransactions?: Array<{
    entryId: string;
    entryNumber: string | null;
    date: string;
    memo: string | null;
    amount: number;
  }>;
  netCashChange: number;
  openingCash?: number;
  closingCash?: number;
  cashProof?: { isBalanced: boolean; difference: number };
}

/** Prior-year comparative under a summary figure. */
function PriorYear({
  value,
  currency,
}: {
  value: number | undefined;
  currency: string;
  locale?: string;
}) {
  if (value === undefined) return null;
  return (
    <p className="text-xs text-muted-foreground tabular-nums mt-1">
      <T k="statements.priorYear" />: <Money amount={value} currency={currency} />
    </p>
  );
}

/** Section subtotal band inside a statement card: a full-width tinted row, aligned with the table cells. */
function SubtotalRow({
  label,
  amount,
  currency,
}: {
  label: string;
  amount: number;
  currency: string;
  locale?: string;
}) {
  return (
    <div className="my-3 flex items-center justify-between gap-4 rounded-md bg-muted/60 px-4 py-2 text-sm font-semibold text-foreground">
      <span>
        <T k={label} />
      </span>
      <span className="tabular-nums">
        <Money amount={amount} currency={currency} />
      </span>
    </div>
  );
}

/**
 * T-1009: the server's P&L lines below operating expenses, in the server's order: operating
 * profit, other expenses, profit before tax, income tax. Every figure is the server's.
 */
function ServerPlTail({
  statement,
  currency,
  locale,
}: {
  statement: NonNullable<ProfitLossData["statement"]>;
  currency: string;
  locale: string;
}) {
  const s = statement.sections;
  const rows: Array<{ key: string; label: string; amount: number; lines?: AccountBreakdown[] }> =
    [];
  if (statement.operatingProfit !== undefined)
    rows.push({
      key: "op",
      label: "reportCenter.operatingProfit",
      amount: statement.operatingProfit,
    });
  if (statement.otherExpenses)
    rows.push({
      key: "oe",
      label: "reportCenter.otherExpenses",
      amount: statement.otherExpenses,
      lines: s.otherExpenses?.lines,
    });
  if (statement.profitBeforeTax !== undefined)
    rows.push({
      key: "pbt",
      label: "reportCenter.profitBeforeTax",
      amount: statement.profitBeforeTax,
    });
  if (statement.incomeTaxExpense)
    rows.push({
      key: "tax",
      label: "reportCenter.incomeTaxExpense",
      amount: statement.incomeTaxExpense,
      lines: s.incomeTax?.lines,
    });
  return (
    <div data-testid="pl-server-tail">
      {rows.map((r) => (
        <div key={r.key}>
          <SubtotalRow label={r.label} amount={r.amount} currency={currency} locale={locale} />
          {r.lines && r.lines.length > 0 ? (
            <BreakdownTable items={r.lines} locale={locale} currency={currency} />
          ) : null}
        </div>
      ))}
    </div>
  );
}

type FinancialStatementTab = "profit-loss" | "balance-sheet" | "cash-flow";

function financialStatementTabFromSearch(search: string): FinancialStatementTab {
  const tab = new URLSearchParams(search).get("tab");
  if (tab === "balance-sheet" || tab === "cash-flow") return tab;
  return "profit-loss";
}

// E2 (J3-r2): the default range starts on the company's fiscal-year start, not 1 January.
function getDefaultDateRange(fyStartMonth?: number | null) {
  return fiscalYearToDate(fyStartMonth, uaeTodayAsLocalDate());
}

function prepareCashFlowExport(data: CashFlowData, currency: string): ExportData[] {
  const detailRows = [
    ...data.operating.breakdown.map((item) => ({ activity: "Operating", ...item })),
    ...data.investing.breakdown.map((item) => ({ activity: "Investing", ...item })),
    ...data.financing.breakdown.map((item) => ({ activity: "Financing", ...item })),
  ];

  return [
    {
      sheetName: "Cash Flow Statement",
      columns: [
        { header: "Metric", key: "metric", width: 34 },
        { header: `Amount (${currency})`, key: "amount", width: 18 },
      ],
      rows: [
        { metric: "Period start", amount: data.startDate },
        { metric: "Period end", amount: data.endDate },
        { metric: "Opening cash", amount: data.openingCash ?? "" },
        { metric: "Net operating cash flow", amount: data.operating.total.toFixed(2) },
        { metric: "Net investing cash flow", amount: data.investing.total.toFixed(2) },
        { metric: "Net financing cash flow", amount: data.financing.total.toFixed(2) },
        {
          metric: "Effect of exchange-rate changes on cash",
          amount: (data.fxEffect?.total ?? 0).toFixed(2),
        },
        { metric: "Net cash change", amount: data.netCashChange.toFixed(2) },
        { metric: "Closing cash", amount: data.closingCash ?? "" },
      ],
    },
    {
      sheetName: "Cash Flow Detail",
      columns: [
        { header: "Activity", key: "activity", width: 16 },
        { header: "Code", key: "accountCode", width: 12 },
        { header: "Account", key: "accountName", width: 34 },
        { header: `Amount (${currency})`, key: "amount", width: 18 },
      ],
      rows: detailRows.map((row) => ({
        activity: row.activity,
        accountCode: row.accountCode || "",
        accountName: (currentExportLocale() === "ar" && row.accountNameAr) || row.accountName || "",
        amount: row.amount.toFixed(2),
      })),
    },
  ];
}

function BreakdownTable({
  items,
  locale,
  currency,
}: {
  items: AccountBreakdown[];
  locale?: string;
  currency: string;
}) {
  if (items.length === 0) {
    return (
      <p className="text-sm text-muted-foreground py-2">
        <T k="pageLabels.noEntriesFound" />
      </p>
    );
  }
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>
            <T k="statements.colCode" />
          </TableHead>
          <TableHead>
            <T k="pages.account" />
          </TableHead>
          <TableHead data-numeric>
            <T k="pages.amount" />
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {items.map((item) => (
          <TableRow key={item.accountId}>
            <TableCell className="tabular-nums text-sm">{item.accountCode}</TableCell>
            <TableCell>
              <span dir="auto">
                {locale === "ar" && item.accountNameAr ? item.accountNameAr : item.accountName}
              </span>
            </TableCell>
            <TableCell data-numeric>
              <Money amount={item.amount} currency={currency} />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

/**
 * A retry of a query that has no data clears `error` and returns to pending. Hold the last
 * failure until data arrives so the Try again control stays mounted and keeps keyboard focus.
 * The held failure is scoped to the full query key: a different request (other dates or
 * company) never inherits it and shows its own loading skeleton.
 */
function useStickyQueryError(
  error: unknown,
  hasData: boolean,
  queryKey: readonly unknown[]
): unknown {
  const key = JSON.stringify(queryKey);
  const [sticky, setSticky] = useState<{ key: string; error: unknown } | null>(null);
  if (error && (sticky?.key !== key || sticky.error !== error)) setSticky({ key, error });
  else if (!error && hasData && sticky) setSticky(null);
  if (error) return error;
  if (hasData) return null;
  return sticky?.key === key ? sticky.error : null;
}

// ================================
// Profit & Loss Tab
// ================================

function ProfitLossTab({
  companyId,
  locale,
  currency,
  fyStartMonth,
}: {
  companyId: string;
  locale: string;
  currency: string;
  fyStartMonth?: number | null;
}) {
  const { toast } = useToast();
  const defaults = getDefaultDateRange(fyStartMonth);
  const [startDate, setStartDate] = useState(defaults.startDate);
  const [endDate, setEndDate] = useState(defaults.endDate);
  const [queryDates, setQueryDates] = useState(defaults);

  const queryKey = [
    `/api/companies/${companyId}/financial-statements/profit-loss?startDate=${queryDates.startDate}&endDate=${queryDates.endDate}&compareTo=prior_year`,
  ];
  const { data, isLoading, isFetching, fetchStatus, error, refetch } = useQuery<ProfitLossData>({
    queryKey,
    enabled: !!companyId,
  });
  const loadError = useStickyQueryError(error, data != null, queryKey);

  // Sweep: "Generate" with unchanged dates did nothing (cached query); it now re-reads.
  const handleGenerate = () => {
    if (startDate === queryDates.startDate && endDate === queryDates.endDate) void refetch();
    else setQueryDates({ startDate, endDate });
  };
  const handleExport = async () => {
    if (!data) return;
    try {
      await exportToExcel(
        [
          prepareProfitLossForExport({
            // T-993: the kernel statement (sections, gross profit, net profit) the screen shows.
            ...(data.statement ?? {}),
            revenue: data.breakdown.revenue,
            expenses: data.breakdown.expenses,
            totalRevenue: data.revenue,
            totalExpenses: data.expenses,
            netProfit: data.netIncome,
            reportCurrency: currency,
          }),
        ],
        `profit-and-loss-${data.startDate.slice(0, 10)}-to-${data.endDate.slice(0, 10)}`
      );
      toast({ title: translateNow("toasts.reportExported") });
    } catch (exportError: any) {
      toast({
        variant: "destructive",
        title: translateNow("toasts.exportFailed"),
        description: exportError?.message,
      });
    }
  };
  const totals = plDisplayTotals(
    data?.statement,
    data?.revenue ?? 0,
    data?.expenses ?? 0,
    data?.netIncome ?? 0
  );
  const sections = data?.statement?.sections;
  const operatingExpenseLines = !data
    ? []
    : totals.fromServerSections && sections?.operatingExpenses
      ? sections.operatingExpenses.lines
      : operatingExpenseLinesOf(data.breakdown.expenses, sections?.costOfSales.lines);

  return (
    <div className="space-y-4">
      <Card>
        <CardContent className="pt-6">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-[1fr_1fr_auto_auto] items-end">
            <div className="space-y-2">
              <Label>
                <T k="pages.startDate" />
              </Label>
              <DatePicker value={startDate} onChange={setStartDate} />
            </div>
            <div className="space-y-2">
              <Label>
                <T k="pages.endDate" />
              </Label>
              <DatePicker value={endDate} onChange={setEndDate} />
            </div>
            <Button
              onClick={handleGenerate}
              disabled={isFetching}
              aria-busy={isFetching}
              className="md:justify-self-end"
            >
              {isFetching ? (
                <Loader2 className="h-4 w-4 me-2 animate-spin" />
              ) : (
                <Search className="h-4 w-4 me-2" />
              )}
              <T k="pages.generate" />
            </Button>
            <Button variant="outline" onClick={() => void handleExport()} disabled={!data}>
              <Download className="h-4 w-4 me-2" />
              <T k="pages.export" />
            </Button>
          </div>
        </CardContent>
      </Card>

      {isLoading && !loadError && (
        <div className="space-y-4">
          <Skeleton className="h-32 w-full" />
          <Skeleton className="h-48 w-full" />
        </div>
      )}

      {loadError ? (
        <StatementLoadError
          messageKey="statements.loadFailed"
          onRetry={() => void refetch()}
          retrying={isFetching}
          paused={fetchStatus === "paused"}
        />
      ) : null}

      {data && (
        <>
          {/* Summary Cards */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <Card>
              <CardHeader className="pb-2">
                <CardDescription>
                  <T k="pages.totalRevenue" />
                </CardDescription>
                <CardTitle className="text-h1 font-semibold">
                  <Money amount={data.revenue} currency={currency} />
                </CardTitle>
                <PriorYear
                  value={data.statement?.comparison?.totals.totalIncome}
                  currency={currency}
                  locale={locale}
                />
              </CardHeader>
            </Card>
            <Card>
              <CardHeader className="pb-2">
                <CardDescription>
                  <T k="pages.totalExpenses" />
                </CardDescription>
                <CardTitle className="text-h1 font-semibold">
                  <Money amount={data.expenses} currency={currency} />
                </CardTitle>
                <PriorYear
                  value={data.statement?.comparison?.totals.totalExpenses}
                  currency={currency}
                  locale={locale}
                />
              </CardHeader>
            </Card>
            <Card>
              <CardHeader className="pb-2">
                <CardDescription>
                  <T k="pages.netIncome" />
                </CardDescription>
                <CardTitle
                  className={`text-h1 font-semibold ${data.netIncome >= 0 ? "text-foreground" : "text-negative"}`}
                >
                  <Money amount={data.netIncome} currency={currency} />
                </CardTitle>
                <PriorYear
                  value={data.statement?.comparison?.totals.netProfit}
                  currency={currency}
                  locale={locale}
                />
              </CardHeader>
            </Card>
          </div>

          {/* Revenue Breakdown */}
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">
                <T k="pages.revenue" />
              </CardTitle>
              <CardDescription>
                {formatDate(data.startDate, locale)} - {formatDate(data.endDate, locale)}
              </CardDescription>
            </CardHeader>
            <CardContent>
              {/* N5: revenue rows, total revenue, then cost of sales and gross profit, then
                  expenses. Cost-of-sales accounts are shown once (not again under expenses). */}
              <BreakdownTable
                items={data.statement?.sections.revenue.lines ?? data.breakdown.revenue}
                locale={locale}
                currency={currency}
              />
              <Separator className="my-2" />
              <div
                className="flex justify-between items-center font-bold py-2"
                data-testid="pl-total-revenue"
              >
                <span>
                  <T k="pages.totalRevenue" />
                </span>
                <span className="tabular-nums">
                  <Money amount={totals.revenue} currency={currency} />
                </span>
              </div>
              {data.statement && data.statement.costOfSales !== 0 && (
                <>
                  <SubtotalRow
                    label="statements.costOfSales"
                    amount={data.statement.costOfSales}
                    currency={currency}
                    locale={locale}
                  />
                  <BreakdownTable
                    items={data.statement.sections.costOfSales.lines}
                    locale={locale}
                    currency={currency}
                  />
                </>
              )}
              {data.statement && (
                <div data-testid="pl-gross-profit">
                  <SubtotalRow
                    label="statements.grossProfit"
                    amount={totals.grossProfit}
                    currency={currency}
                    locale={locale}
                  />
                </div>
              )}
              {data.statement && data.statement.otherIncome !== 0 && (
                <div data-testid="pl-other-income">
                  <SubtotalRow
                    label="statements.otherIncome"
                    amount={data.statement.otherIncome}
                    currency={currency}
                    locale={locale}
                  />
                  <BreakdownTable
                    items={data.statement.sections.otherIncome.lines}
                    locale={locale}
                    currency={currency}
                  />
                </div>
              )}
            </CardContent>
          </Card>

          {/* Expense Breakdown */}
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">
                <T k="pages.expenses" />
              </CardTitle>
            </CardHeader>
            <CardContent>
              <BreakdownTable items={operatingExpenseLines} locale={locale} currency={currency} />
              <Separator className="my-2" />
              <div
                className="flex justify-between items-center font-bold py-2"
                data-testid="pl-operating-expenses"
              >
                <span>
                  <T
                    k={
                      totals.fromServerSections
                        ? "statements.operatingExpenses"
                        : "statements.totalExpensesExclCostOfSales"
                    }
                  />
                </span>
                <span className="tabular-nums">
                  <Money amount={totals.operatingExpenses} currency={currency} />
                </span>
              </div>
              {totals.fromServerSections && data.statement && (
                <ServerPlTail statement={data.statement} currency={currency} locale={locale} />
              )}
              {data.statement && (
                <div data-testid="pl-net-profit">
                  <SubtotalRow
                    label="statements.netProfit"
                    amount={totals.netProfit}
                    currency={currency}
                    locale={locale}
                  />
                </div>
              )}
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}

// ================================
// Balance Sheet Tab
// ================================

function BalanceSheetTab({
  companyId,
  locale,
  currency,
}: {
  companyId: string;
  locale: string;
  currency: string;
}) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const today = uaeToday();
  const [asOfDate, setAsOfDate] = useState(today);
  const [queryDate, setQueryDate] = useState(today);

  const queryKey = [
    `/api/companies/${companyId}/financial-statements/balance-sheet?asOfDate=${queryDate}&compareTo=prior_year`,
  ];
  const { data, isLoading, isFetching, fetchStatus, error, refetch } = useQuery<BalanceSheetData>({
    queryKey,
    enabled: !!companyId,
  });
  const loadError = useStickyQueryError(error, data != null, queryKey);

  const handleExport = async () => {
    if (!data) return;
    try {
      await exportToExcel(
        [
          prepareBalanceSheetForExport(
            {
              assets: data.assets.breakdown,
              totalAssets: data.assets.total,
              liabilities: data.liabilities.breakdown,
              totalLiabilities: data.liabilities.total,
              equity: data.equity.breakdown,
              totalEquity: data.equity.total,
              totalLiabilitiesAndEquity: data.totalLiabilitiesAndEquity,
              difference: data.difference,
              reportCurrency: currency,
            },
            { asOf: data.asOfDate }
          ),
        ],
        `balance-sheet-${data.asOfDate.slice(0, 10)}`
      );
      toast({ title: translateNow("toasts.reportExported") });
    } catch (exportError: any) {
      toast({
        variant: "destructive",
        title: translateNow("toasts.exportFailed"),
        description: exportError?.message,
      });
    }
  };

  const handleGenerate = () => {
    if (asOfDate === queryDate) void refetch();
    else setQueryDate(asOfDate);
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardContent className="pt-6">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-[1fr_auto_auto] items-end">
            <div className="space-y-2">
              <Label>
                <T k="statements.asOfDate" />
              </Label>
              <DatePicker value={asOfDate} onChange={setAsOfDate} />
            </div>
            <Button
              onClick={handleGenerate}
              disabled={isFetching}
              aria-busy={isFetching}
              className="md:justify-self-end"
            >
              {isFetching ? (
                <Loader2 className="h-4 w-4 me-2 animate-spin" />
              ) : (
                <Search className="h-4 w-4 me-2" />
              )}
              <T k="pages.generate" />
            </Button>
            <Button variant="outline" onClick={() => void handleExport()} disabled={!data}>
              <Download className="h-4 w-4 me-2" />
              <T k="pages.export" />
            </Button>
          </div>
        </CardContent>
      </Card>

      {isLoading && !loadError && (
        <div className="space-y-4">
          <Skeleton className="h-32 w-full" />
          <Skeleton className="h-48 w-full" />
        </div>
      )}

      {loadError ? (
        <StatementLoadError
          messageKey="statements.loadFailed"
          onRetry={() => void refetch()}
          retrying={isFetching}
          paused={fetchStatus === "paused"}
        />
      ) : null}

      {data && (
        <>
          {data.warnings?.some((warning) => warning.code === "OVERDRAWN_CASH_ACCOUNTS") && (
            <p
              role="status"
              className="rounded-md bg-warning-subtle p-3 text-small text-warning-subtle-foreground"
            >
              <T k="statements.overdrawnCashAccounts" />
            </p>
          )}
          {/* Balance Check */}
          <div className="flex items-center gap-2">
            {data.isBalanced ? (
              <Badge variant="success" dot>
                <T k="statements.balanced" />
              </Badge>
            ) : (
              <Badge variant="danger" dot data-testid="badge-out-of-balance">
                {formatMessage(t["statements.outOfBalanceBy"], {
                  amount: formatCurrency(data.difference ?? 0, currency, locale),
                })}
              </Badge>
            )}
            <span className="text-sm text-muted-foreground">
              {formatMessage(t["statements.asOf"], { date: formatDate(data.asOfDate, locale) })}
            </span>
          </div>
          {!data.isBalanced && (
            <div
              role="alert"
              className="rounded-lg border border-danger/30 bg-danger-subtle p-3 text-small text-danger-subtle-foreground"
              data-testid="banner-out-of-balance"
            >
              {formatMessage(t["statements.outOfBalance"], {
                amount: formatCurrency(data.difference ?? 0, currency, locale),
              })}
            </div>
          )}

          {/* Summary */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <Card>
              <CardHeader className="pb-2">
                <CardDescription>
                  <T k="pages.totalAssets" />
                </CardDescription>
                <CardTitle className="text-2xl">
                  <Money amount={data.assets.total} currency={currency} />
                </CardTitle>
                <PriorYear
                  value={data.statement?.comparison?.totalAssets}
                  currency={currency}
                  locale={locale}
                />
              </CardHeader>
            </Card>
            <Card>
              <CardHeader className="pb-2">
                <CardDescription>
                  <T k="pages.totalLiabilities" />
                </CardDescription>
                <CardTitle className="text-2xl">
                  <Money amount={data.liabilities.total} currency={currency} />
                </CardTitle>
                <PriorYear
                  value={data.statement?.comparison?.totalLiabilities}
                  currency={currency}
                  locale={locale}
                />
              </CardHeader>
            </Card>
            <Card>
              <CardHeader className="pb-2">
                <CardDescription>
                  <T k="pages.totalEquity" />
                </CardDescription>
                <CardTitle className="text-2xl">
                  <Money amount={data.equity.total} currency={currency} />
                </CardTitle>
                <PriorYear
                  value={data.statement?.comparison?.totalEquity}
                  currency={currency}
                  locale={locale}
                />
              </CardHeader>
            </Card>
          </div>

          {/* Assets */}
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">
                <T k="pages.assets" />
              </CardTitle>
            </CardHeader>
            <CardContent>
              <BreakdownTable items={data.assets.breakdown} locale={locale} currency={currency} />
              {data.assets.current && data.assets.nonCurrent && (
                <>
                  <SubtotalRow
                    label="statements.currentAssets"
                    amount={data.assets.current.total}
                    currency={currency}
                    locale={locale}
                  />
                  <SubtotalRow
                    label="statements.nonCurrentAssets"
                    amount={data.assets.nonCurrent.total}
                    currency={currency}
                    locale={locale}
                  />
                </>
              )}
              <Separator className="my-2" />
              <div className="flex justify-between items-center font-bold py-2">
                <span>
                  <T k="pages.totalAssets" />
                </span>
                <span className="tabular-nums">
                  <Money amount={data.assets.total} currency={currency} />
                </span>
              </div>
            </CardContent>
          </Card>

          {/* Liabilities */}
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">
                <T k="pages.liabilities" />
              </CardTitle>
            </CardHeader>
            <CardContent>
              <BreakdownTable
                items={data.liabilities.breakdown}
                locale={locale}
                currency={currency}
              />
              {data.liabilities.current && data.liabilities.nonCurrent && (
                <>
                  <SubtotalRow
                    label="statements.currentLiabilities"
                    amount={data.liabilities.current.total}
                    currency={currency}
                    locale={locale}
                  />
                  <SubtotalRow
                    label="statements.nonCurrentLiabilities"
                    amount={data.liabilities.nonCurrent.total}
                    currency={currency}
                    locale={locale}
                  />
                </>
              )}
              <Separator className="my-2" />
              <div className="flex justify-between items-center font-bold py-2">
                <span>
                  <T k="pages.totalLiabilities" />
                </span>
                <span className="tabular-nums">
                  <Money amount={data.liabilities.total} currency={currency} />
                </span>
              </div>
            </CardContent>
          </Card>

          {/* Equity */}
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">
                <T k="pages.equity" />
              </CardTitle>
            </CardHeader>
            <CardContent>
              {/* R11-06: capital, retained earnings brought forward and current
                  year earnings are separate lines. */}
              <BreakdownTable
                items={data.equity.capital?.lines ?? data.equity.breakdown}
                locale={locale}
                currency={currency}
              />
              {data.equity.retainedEarningsBroughtForward !== undefined && (
                <SubtotalRow
                  label="statements.retainedEarningsBf"
                  amount={data.equity.retainedEarningsBroughtForward}
                  currency={currency}
                  locale={locale}
                />
              )}
              {!!data.equity.retainedEarningsMovements && (
                <SubtotalRow
                  label="statements.retainedEarningsMovements"
                  amount={data.equity.retainedEarningsMovements}
                  currency={currency}
                  locale={locale}
                />
              )}
              {data.equity.currentYearEarnings !== undefined && (
                <SubtotalRow
                  label="statements.currentYearEarnings"
                  amount={data.equity.currentYearEarnings}
                  currency={currency}
                  locale={locale}
                />
              )}
              <Separator className="my-2" />
              <div className="flex justify-between items-center font-bold py-2">
                <span>
                  <T k="pages.totalEquity" />
                </span>
                <span className="tabular-nums">
                  <Money amount={data.equity.total} currency={currency} />
                </span>
              </div>
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}

// ================================
// Cash Flow Tab
// ================================

function CashFlowTab({
  companyId,
  locale,
  currency,
  fyStartMonth,
}: {
  companyId: string;
  locale: string;
  currency: string;
  fyStartMonth?: number | null;
}) {
  const { toast } = useToast();
  const { t } = useTranslation();
  const defaults = getDefaultDateRange(fyStartMonth);
  const [startDate, setStartDate] = useState(defaults.startDate);
  const [endDate, setEndDate] = useState(defaults.endDate);
  const [queryDates, setQueryDates] = useState(defaults);

  const queryKey = [
    `/api/companies/${companyId}/financial-statements/cash-flow?startDate=${queryDates.startDate}&endDate=${queryDates.endDate}`,
  ];
  const { data, isLoading, isFetching, fetchStatus, error, refetch } = useQuery<CashFlowData>({
    queryKey,
    enabled: !!companyId,
  });
  const loadError = useStickyQueryError(error, data != null, queryKey);

  // Sweep: "Generate" with unchanged dates did nothing (cached query); it now re-reads.
  const handleGenerate = () => {
    if (startDate === queryDates.startDate && endDate === queryDates.endDate) void refetch();
    else setQueryDates({ startDate, endDate });
  };

  const handleExport = async () => {
    if (!data) return;

    try {
      await exportToExcel(
        prepareCashFlowExport(data, currency),
        `cash-flow-statement-${data.startDate.slice(0, 10)}-to-${data.endDate.slice(0, 10)}`
      );
      toast({
        title: translateNow("toasts.cashFlowExported"),
        description: translateNow("toasts.theStatementWorkbookHasBeenDownloadedFor"),
      });
    } catch (exportError: any) {
      toast({
        variant: "destructive",
        title: translateNow("toasts.exportFailed"),
        description:
          exportError?.message || translateNow("toasts.couldNotExportTheCashFlowStatement"),
      });
    }
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardContent className="pt-6">
          <div className="grid grid-cols-1 md:grid-cols-[1fr_1fr_auto_auto] gap-4 items-end">
            <div className="space-y-2">
              <Label>
                <T k="pages.startDate" />
              </Label>
              <DatePicker value={startDate} onChange={setStartDate} />
            </div>
            <div className="space-y-2">
              <Label>
                <T k="pages.endDate" />
              </Label>
              <DatePicker value={endDate} onChange={setEndDate} />
            </div>
            <Button
              onClick={handleGenerate}
              disabled={isFetching}
              aria-busy={isFetching}
              className="md:justify-self-end"
            >
              {isFetching ? (
                <Loader2 className="h-4 w-4 me-2 animate-spin" />
              ) : (
                <Search className="h-4 w-4 me-2" />
              )}
              <T k="pages.generate" />
            </Button>
            <Button variant="outline" onClick={() => void handleExport()} disabled={!data}>
              <Download className="h-4 w-4 me-2" />
              <T k="pages.export" />
            </Button>
          </div>
        </CardContent>
      </Card>

      {isLoading && !loadError && (
        <div className="space-y-4">
          <Skeleton className="h-32 w-full" />
          <Skeleton className="h-48 w-full" />
        </div>
      )}

      {loadError ? (
        <StatementLoadError
          messageKey="pageLabels.failedToLoadCashFlowStatement"
          onRetry={() => void refetch()}
          retrying={isFetching}
          paused={fetchStatus === "paused"}
        />
      ) : null}

      {data && (
        <>
          {/* One summary strip: opening, net change, closing and the proof against the cash/bank accounts. The three activity totals sit under their breakdown tables below. */}
          <Card className="border-border-strong" data-testid="cash-flow-summary">
            <CardContent className="pt-6">
              <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                {data.openingCash !== undefined && (
                  <div>
                    <p className="text-sm text-muted-foreground">
                      <T k="statements.openingCash" />
                    </p>
                    <p className="text-xl font-semibold">
                      <CashBalance amount={data.openingCash} currency={currency} />
                    </p>
                  </div>
                )}
                <div>
                  <p className="text-sm text-muted-foreground">
                    <T k="pageLabels.netCashChange" />
                  </p>
                  <p
                    className={`text-xl font-semibold ${data.netCashChange >= 0 ? "text-foreground" : "text-negative"}`}
                  >
                    <Money amount={data.netCashChange} currency={currency} />
                  </p>
                </div>
                {data.closingCash !== undefined && (
                  <div>
                    <p className="text-sm text-muted-foreground">
                      <T k="statements.closingCash" />
                    </p>
                    <p className="text-xl font-semibold">
                      <CashBalance amount={data.closingCash} currency={currency} />
                    </p>
                  </div>
                )}
              </div>
              {data.openingCash !== undefined && data.closingCash !== undefined && (
                <div className="mt-4 text-sm">
                  {data.cashProof?.isBalanced !== false ? (
                    <span className="text-success flex items-center gap-2">
                      <CheckCircle2 className="h-4 w-4" />
                      <T k="statements.cashProofOk" />
                    </span>
                  ) : (
                    <span className="text-destructive flex items-center gap-2" role="alert">
                      <XCircle className="h-4 w-4" />
                      {formatMessage(t["statements.cashProofFail"], {
                        amount: formatCurrency(data.cashProof.difference, currency, locale),
                      })}
                    </span>
                  )}
                </div>
              )}
            </CardContent>
          </Card>

          {/* Operating Activities */}
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">
                <T k="pageLabels.operatingActivities" />
              </CardTitle>
              <CardDescription>
                <T k="pageLabels.cashFromDayToDayBusinessOperations" />
              </CardDescription>
            </CardHeader>
            <CardContent>
              <BreakdownTable
                items={data.operating.breakdown}
                locale={locale}
                currency={currency}
              />
              <Separator className="my-2" />
              <div className="flex justify-between items-center font-bold py-2">
                <span>
                  <T k="pageLabels.netOperatingCashFlow" />
                </span>
                <span className="tabular-nums">
                  <Money amount={data.operating.total} currency={currency} />
                </span>
              </div>
            </CardContent>
          </Card>

          {/* Investing Activities */}
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">
                <T k="pageLabels.investingActivities" />
              </CardTitle>
              <CardDescription>
                <T k="pageLabels.investingActivitiesHint" />
              </CardDescription>
            </CardHeader>
            <CardContent>
              {data.investing.breakdown.length === 0 ? (
                <p className="text-sm text-muted-foreground py-2">
                  <T k="pageLabels.noInvestingActivitiesInThisPeriod" />
                </p>
              ) : (
                <BreakdownTable
                  items={data.investing.breakdown}
                  locale={locale}
                  currency={currency}
                />
              )}
              <Separator className="my-2" />
              <div className="flex justify-between items-center font-bold py-2">
                <span>
                  <T k="pageLabels.netInvestingCashFlow" />
                </span>
                <span className="tabular-nums">
                  <Money amount={data.investing.total} currency={currency} />
                </span>
              </div>
            </CardContent>
          </Card>

          {/* Financing Activities */}
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">
                <T k="pageLabels.financingActivities" />
              </CardTitle>
              <CardDescription>
                <T k="pageLabels.cashFromDebtEquityAndDividends" />
              </CardDescription>
            </CardHeader>
            <CardContent>
              {data.financing.breakdown.length === 0 ? (
                <p className="text-sm text-muted-foreground py-2">
                  <T k="pageLabels.noFinancingActivitiesInThisPeriod" />
                </p>
              ) : (
                <BreakdownTable
                  items={data.financing.breakdown}
                  locale={locale}
                  currency={currency}
                />
              )}
              <Separator className="my-2" />
              <div className="flex justify-between items-center font-bold py-2">
                <span>
                  <T k="pageLabels.netFinancingCashFlow" />
                </span>
                <span className="tabular-nums">
                  <Money amount={data.financing.total} currency={currency} />
                </span>
              </div>
            </CardContent>
          </Card>

          {/* A3 (C5): effect of exchange-rate changes on cash, apart from the three activities */}
          {data.fxEffect && data.fxEffect.total !== 0 ? (
            <Card data-testid="cash-flow-fx-effect">
              <CardContent className="pt-6">
                <div className="flex justify-between items-center font-bold">
                  <span>
                    <T k="pageLabels.fxEffectOnCash" />
                  </span>
                  <span className="tabular-nums">
                    <Money amount={data.fxEffect.total} currency={currency} />
                  </span>
                </div>
              </CardContent>
            </Card>
          ) : null}

          {data.nonCashTransactions && data.nonCashTransactions.length > 0 ? (
            <Card data-testid="cash-flow-non-cash">
              <CardContent className="pt-6 space-y-2">
                <div className="font-bold">
                  <T k="pageLabels.nonCashTransactions" />
                </div>
                <p className="text-xs text-muted-foreground">
                  <T k="pageLabels.nonCashTransactionsHint" />
                </p>
                <ul className="text-sm">
                  {data.nonCashTransactions.map((n) => (
                    <li key={n.entryId} className="flex justify-between gap-4 py-1">
                      <span className="min-w-0 truncate">
                        <span className="tabular-nums">{formatDate(n.date, locale)}</span>
                        {n.entryNumber || n.memo ? (
                          <span className="ms-2 text-muted-foreground" dir="auto">
                            {[n.entryNumber, n.memo].filter(Boolean).join(" · ")}
                          </span>
                        ) : null}
                      </span>
                      <span className="tabular-nums">
                        <Money amount={n.amount} currency={currency} />
                      </span>
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          ) : null}
        </>
      )}
    </div>
  );
}

// ================================
// Main Page Component
// ================================

export default function FinancialStatements() {
  const { t, locale } = useTranslation();
  const { companyId, company, isLoading: isLoadingCompany } = useDefaultCompany();
  const currency = moneyCurrencyOf(company?.baseCurrency);
  const fyStartMonth = (company as { fiscalYearStartMonth?: number | null } | null | undefined)
    ?.fiscalYearStartMonth;
  const search = useSearch();
  const [, navigate] = useLocation();
  const activeTab = financialStatementTabFromSearch(search ? `?${search}` : "");

  const handleTabChange = (value: string) => {
    const nextTab = financialStatementTabFromSearch(`?tab=${value}`);
    navigate(
      nextTab === "profit-loss" ? "/financial-statements" : `/financial-statements?tab=${nextTab}`
    );
  };

  if (isLoadingCompany) {
    return (
      <div className="p-6 space-y-4">
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  if (!companyId) {
    return (
      <div className="p-6">
        <p className="text-muted-foreground">
          <T k="pages.noCompanyFoundPleaseCreateACompanyFirst" />
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow={t["shell.nav.accounting"]}
        title={t["statements.pageTitle"]}
        description={t["statements.pageDesc"]}
        backHref="/reports"
        backLabel={t["reportCenter.backToReports"]}
      />
      <BooksStatusStrip companyId={companyId} />

      <Tabs value={activeTab} onValueChange={handleTabChange} className="space-y-4">
        <TabsList>
          <TabsTrigger value="profit-loss" className="flex items-center gap-2">
            <BarChart3 className="hidden h-4 w-4 sm:block" />
            <span className="sm:hidden">{t["statements.tabShortPl"]}</span>
            <span className="hidden sm:inline">
              <T k="pageLabels.profitAndLoss" />
            </span>
          </TabsTrigger>
          <TabsTrigger value="balance-sheet" className="flex items-center gap-2">
            <Scale className="hidden h-4 w-4 sm:block" />
            <span className="sm:hidden">{t["statements.tabShortBs"]}</span>
            <span className="hidden sm:inline">
              <T k="pages.balanceSheet" />
            </span>
          </TabsTrigger>
          <TabsTrigger value="cash-flow" className="flex items-center gap-2">
            <Banknote className="hidden h-4 w-4 sm:block" />
            <span className="sm:hidden">{t["statements.tabShortCf"]}</span>
            <span className="hidden sm:inline">
              <T k="pages.cashFlow" />
            </span>
          </TabsTrigger>
        </TabsList>

        <TabsContent value="profit-loss">
          <ProfitLossTab
            companyId={companyId}
            locale={locale}
            currency={currency}
            fyStartMonth={fyStartMonth}
          />
        </TabsContent>

        <TabsContent value="balance-sheet">
          <BalanceSheetTab companyId={companyId} locale={locale} currency={currency} />
        </TabsContent>

        <TabsContent value="cash-flow">
          <CashFlowTab
            companyId={companyId}
            locale={locale}
            currency={currency}
            fyStartMonth={fyStartMonth}
          />
        </TabsContent>
      </Tabs>
    </div>
  );
}
