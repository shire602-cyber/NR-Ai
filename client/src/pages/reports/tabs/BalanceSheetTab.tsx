// Reports > bs tab.
// Split out of Reports.tsx (W5-A, R20-09); state comes from useReportsPage via context.
import { BalanceCheck, StatementDownloads } from "../StatementParts";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { T } from "@/components/layout/T";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { format } from "date-fns";
import { formatMessage, useTranslation } from "@/lib/i18n";
import { formatDate } from "@/lib/format-date";
import { Money } from "@/components/ui/money";
import { useReportsPageContext } from "../context";
import { reportQueryState } from "../model/reportQueryState";
import { ReportBody } from "../ReportQueryNotice";

type Line = {
  accountCode?: string;
  accountName?: string | null;
  accountNameAr?: string | null;
  amount?: number;
};

/** Current lines plus any account that only exists in the prior snapshot, by account code. */
function mergeRows(items: readonly Line[], priorItems: readonly Line[] | undefined) {
  const priorByCode = new Map((priorItems ?? []).map((p) => [p.accountCode ?? "", p.amount ?? 0]));
  const rows = items.map((item) => ({
    item,
    amount: item.amount ?? 0,
    priorAmount: priorByCode.get(item.accountCode ?? "") ?? 0,
  }));
  const seen = new Set(items.map((i) => i.accountCode ?? ""));
  for (const p of priorItems ?? []) {
    if (!seen.has(p.accountCode ?? ""))
      rows.push({ item: p, amount: 0, priorAmount: p.amount ?? 0 });
  }
  return rows;
}

export default function BalanceSheetTab() {
  const {
    balanceSheet,
    balanceSheetAsOf,
    bsFetchStatus,
    dateRange,
    reportLoadErrors,
    selectedCompanyId,
    t,
  } = useReportsPageContext();
  const { locale } = useTranslation();
  const currency = balanceSheet?.reportCurrency ?? "AED";
  const state = reportQueryState(balanceSheet, bsFetchStatus, reportLoadErrors.bs?.error);
  // SWEEP: Arabic statements showed English account names and dates.
  const accountLabel = (item: { accountName?: string | null; accountNameAr?: string | null }) =>
    (locale === "ar" && item.accountNameAr) || item.accountName || t["screens.unknownAccount"];
  // As-of mode: PDF/XLSX use the same date as the screen; the equity movement runs from the
  // fiscal year start the server reported (else 1 Jan) to that date.
  const statementTo =
    balanceSheetAsOf ?? (dateRange.to ? format(dateRange.to, "yyyy-MM-dd") : undefined);
  const statementFrom = balanceSheetAsOf
    ? (balanceSheet?.statement?.fiscalYearStart ?? `${balanceSheetAsOf.slice(0, 4)}-01-01`)
    : dateRange.from
      ? format(dateRange.from, "yyyy-MM-dd")
      : undefined;
  const prior = balanceSheetAsOf ? balanceSheet?.statement?.comparison : undefined;
  const currentColumnLabel = balanceSheetAsOf ? formatDate(balanceSheetAsOf, locale) : "";
  const priorColumnLabel = prior
    ? formatMessage(t["reportCenter.bsAsOf.priorYearEndColumn"], {
        date: formatDate(prior.asOf, locale),
      })
    : "";
  const priorLines = (parts?: { current: { lines: Line[] }; nonCurrent: { lines: Line[] } }) =>
    parts ? [...parts.current.lines, ...parts.nonCurrent.lines] : undefined;
  const sections = [
    {
      id: "assets",
      tone: "text-info",
      headingKey: "reportCenter.assets",
      totalKey: "pages.totalAssets",
      items: balanceSheet?.assets ?? [],
      priorItems: priorLines(prior?.assets),
      total: balanceSheet?.totalAssets,
      priorTotal: prior?.totalAssets,
    },
    {
      id: "liabilities",
      tone: "text-destructive",
      headingKey: "reportCenter.liabilities",
      totalKey: "pages.totalLiabilities",
      items: balanceSheet?.liabilities ?? [],
      priorItems: priorLines(prior?.liabilities),
      total: balanceSheet?.totalLiabilities,
      priorTotal: prior?.totalLiabilities,
    },
    {
      id: "equity",
      tone: "text-chart-5",
      headingKey: "reportCenter.equity",
      totalKey: "pages.totalEquity",
      items: balanceSheet?.equity ?? [],
      priorItems: prior?.equity.lines,
      total: balanceSheet?.totalEquity,
      priorTotal: prior?.totalEquity,
    },
  ] as const;
  return (
    <>
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
          <div className="space-y-1.5">
            <CardTitle>{t.balanceSheet}</CardTitle>
            {balanceSheetAsOf ? (
              <p
                className="text-h3 font-semibold text-foreground"
                data-testid="balance-sheet-as-of"
              >
                {formatMessage(t["reportCenter.bsAsOf.heading"], {
                  date: formatDate(balanceSheetAsOf, locale),
                })}
              </p>
            ) : (
              <CardDescription>
                {dateRange.from && dateRange.to
                  ? formatMessage(t["reportCenter.tabs.asOf"], {
                      date: formatDate(dateRange.to, locale),
                    })
                  : t["reportCenter.tabs.balanceSheetToday"]}
              </CardDescription>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <BalanceCheck
              isBalanced={balanceSheet?.isBalanced}
              difference={balanceSheet?.difference}
              currency={balanceSheet?.reportCurrency}
              testId="balance-sheet-balance-check"
            />
            <StatementDownloads
              companyId={selectedCompanyId}
              kind="balance-sheet"
              to={statementTo}
            />
            <StatementDownloads
              companyId={selectedCompanyId}
              kind="changes-in-equity"
              from={statementFrom}
              to={statementTo}
            />
          </div>
        </CardHeader>
        <CardContent>
          <ReportBody
            state={state}
            error={reportLoadErrors.bs}
            testId="report-bs"
            skeletonClassName="h-96"
          >
            <div className="space-y-6">
              {balanceSheet?.warnings?.some(
                (warning) => warning.code === "OVERDRAWN_CASH_ACCOUNTS"
              ) && (
                <p
                  role="status"
                  className="rounded-md bg-warning-subtle p-3 text-small text-warning-subtle-foreground"
                >
                  <T k="statements.overdrawnCashAccounts" />
                </p>
              )}
              {sections.map((section) => (
                <div key={section.id}>
                  <h3 className={`font-semibold mb-3 ${section.tone}`}>
                    <T k={section.headingKey} />
                  </h3>
                  <Table>
                    {prior ? (
                      <TableHeader>
                        <TableRow>
                          <TableHead colSpan={2} />
                          <TableHead data-numeric>{currentColumnLabel}</TableHead>
                          <TableHead data-numeric>{priorColumnLabel}</TableHead>
                        </TableRow>
                      </TableHeader>
                    ) : null}
                    <TableBody>
                      {mergeRows(section.items, section.priorItems).map((row, index) => (
                        <TableRow key={row.item.accountCode || `${section.id}-${index}`}>
                          <TableCell className="tabular-nums text-xs text-muted-foreground">
                            {row.item.accountCode || "-"}
                          </TableCell>
                          <TableCell>{accountLabel(row.item)}</TableCell>
                          <TableCell data-numeric className=" font-medium">
                            <Money amount={row.amount} currency={currency} />
                          </TableCell>
                          {prior ? (
                            <TableCell data-numeric className="font-medium text-muted-foreground">
                              <Money amount={row.priorAmount} currency={currency} />
                            </TableCell>
                          ) : null}
                        </TableRow>
                      ))}
                      <TableRow className="border-t-2">
                        <TableCell colSpan={2} className="font-semibold">
                          <T k={section.totalKey} />
                        </TableCell>
                        <TableCell data-numeric className=" font-semibold">
                          <Money amount={section.total || 0} currency={currency} />
                        </TableCell>
                        {prior ? (
                          <TableCell data-numeric className="font-semibold text-muted-foreground">
                            <Money amount={section.priorTotal || 0} currency={currency} />
                          </TableCell>
                        ) : null}
                      </TableRow>
                    </TableBody>
                  </Table>
                </div>
              ))}
              {balanceSheetAsOf ? (
                <p
                  className="text-small text-muted-foreground"
                  data-testid="balance-sheet-equity-note"
                >
                  <T k="reportCenter.bsAsOf.equityNote" />
                </p>
              ) : null}
            </div>
          </ReportBody>
        </CardContent>
      </Card>
    </>
  );
}
