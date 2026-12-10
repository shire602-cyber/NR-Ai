import { CheckCircle2, XCircle } from "lucide-react";
import { T } from "@/components/layout/T";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { CashBalance } from "@/components/ui/cash-balance";
import { Money } from "@/components/ui/money";
import { Separator } from "@/components/ui/separator";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatCurrency, formatDate } from "@/lib/format";
import { formatMessage, useTranslation } from "@/lib/i18n";
import type { CashFlowAccountBreakdown, CashFlowData } from "./cashFlowExport";

function CashFlowBreakdownTable({
  items,
  locale,
  currency,
}: {
  items: CashFlowAccountBreakdown[];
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

export function CashFlowStatementView({
  data,
  currency,
  locale,
}: {
  data: CashFlowData;
  currency: string;
  locale: string;
}) {
  const { t } = useTranslation();

  return (
    <div className="space-y-4">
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
          <CashFlowBreakdownTable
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
            <CashFlowBreakdownTable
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
            <CashFlowBreakdownTable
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
    </div>
  );
}
