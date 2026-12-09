import { errorHeading } from "@/lib/error-heading";
import { useContext, useState } from "react";
import { TrialReadOnlyContext } from "@/lib/trial-access";
import { useCompanyPermission } from "@/hooks/useCompanyPermission";
import { useMutation, useQuery } from "@tanstack/react-query";
import { LoadErrorState } from "@/components/ui/load-error-state";
import { Info, Wallet } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DatePicker } from "@/components/ui/date-picker";
import { EmptyState } from "@/components/ui/empty-state";
import { formatDate } from "@/lib/format-date";
import { uaeToday } from "@shared/uae-date";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { Field, FormActions, FormGrid } from "@/components/ui/form-layout";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Money, MoneyCell } from "@/components/ui/money";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { accountDisplayName } from "@/lib/account-name";
import { postablePaymentAccounts } from "@/lib/payment-accounts";
import { errorMessage, useHr } from "./shared";
import { StatusBadge } from "./StatusBadge";

interface FundBalance {
  fund: "gpssa" | "adpf";
  accrued: string;
  paid: string;
  outstanding: string;
}

interface PensionPayment {
  id: string;
  fund: "gpssa" | "adpf";
  payment_date: string;
  amount: string;
  reference: string | null;
  status: string;
  entry_number: string | null;
}

interface Account {
  id: string;
  code: string;
  nameEn: string;
  nameAr?: string | null;
  type: string;
  subType?: string | null;
  isArchived?: boolean;
  isActive?: boolean;
}

/**
 * A4 (M14): pension contributions accrued by approved payroll runs (2032), per fund (GPSSA /
 * Abu Dhabi Pension Fund), and the payments that clear them from the bank. The contribution is
 * paid in the fund's own portal; this records the payment.
 */
export function PensionTab({ companyId }: { companyId: string }) {
  const readOnly = useContext(TrialReadOnlyContext);
  // The server requires payroll.approve to record and reverse a pension payment.
  const { gate, can } = useCompanyPermission();
  const { tx, locale } = useHr();
  const { toast } = useToast();
  const liabilityKey = [`/api/companies/${companyId}/payroll/pension-liability`];
  const paymentsKey = [`/api/companies/${companyId}/payroll/pension-payments`];
  const {
    data: liability,
    isPending: liabilityPending,
    isLoadingError: liabilityLoadFailed,
    isRefetchError: liabilityRefreshFailed,
    error: liabilityError,
    refetch: refetchLiability,
  } = useQuery<{ funds: FundBalance[]; totalOutstanding: string }>({
    queryKey: liabilityKey,
  });
  const { data: payments = [] } = useQuery<PensionPayment[]>({ queryKey: paymentsKey });
  const { data: accounts = [] } = useQuery<Account[]>({
    queryKey: [`/api/companies/${companyId}/accounts`],
  });
  const bankAccounts = postablePaymentAccounts(accounts);
  const [paying, setPaying] = useState<FundBalance | null>(null);
  const [amount, setAmount] = useState("");
  const [account, setAccount] = useState("");
  const [date, setDate] = useState(() => uaeToday());
  const [reference, setReference] = useState("");
  const [reversing, setReversing] = useState<PensionPayment | null>(null);

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: liabilityKey });
    queryClient.invalidateQueries({ queryKey: paymentsKey });
  };
  const fail = (err: unknown) =>
    toast({ title: errorHeading(err), description: errorMessage(err), variant: "destructive" });

  const pay = useMutation({
    mutationFn: () => {
      if (!can("payroll.approve")) return Promise.reject(new Error("forbidden"));
      return apiRequest("POST", `/api/companies/${companyId}/payroll/pension-payments`, {
        fund: paying!.fund,
        amount,
        paymentDate: date,
        paymentAccountId: account,
        reference: reference || undefined,
      });
    },
    onSuccess: () => {
      refresh();
      setPaying(null);
      toast({ title: tx("hr.pension.paid") });
    },
    onError: fail,
  });

  const reverse = useMutation({
    mutationFn: (id: string) => {
      if (!can("payroll.approve")) return Promise.reject(new Error("forbidden"));
      return apiRequest(
        "POST",
        `/api/companies/${companyId}/payroll/pension-payments/${id}/reverse`,
        {
          reason: tx("hr.pension.reverseReason"),
        }
      );
    },
    onSuccess: () => {
      refresh();
      setReversing(null);
      toast({ title: tx("hr.pension.reversed") });
    },
    onError: fail,
  });

  const renderPayButton = (f: FundBalance, testIdPrefix = "") => (
    <Button
      size="sm"
      variant="outline"
      disabled={readOnly || !(Number(f.outstanding) > 0)}
      {...gate("payroll.approve")}
      onClick={() => {
        setPaying(f);
        setAmount(f.outstanding);
        setDate(uaeToday());
        setReference("");
      }}
      data-testid={`${testIdPrefix}button-pay-pension-${f.fund}`}
    >
      <Wallet className="me-2 h-4 w-4" aria-hidden />
      {tx("hr.pension.pay")}
    </Button>
  );

  const renderReverseButton = (p: PensionPayment, testIdPrefix = "") =>
    p.status === "posted" ? (
      <Button
        size="sm"
        variant="ghost"
        disabled={readOnly || reverse.isPending}
        {...gate("payroll.approve")}
        onClick={() => setReversing(p)}
        data-testid={`${testIdPrefix}button-reverse-pension-${p.id}`}
      >
        {tx("hr.pension.reverse")}
      </Button>
    ) : null;

  return (
    <Card>
      <CardHeader>
        <CardTitle>{tx("hr.pension.title")}</CardTitle>
        <CardDescription>{tx("hr.pension.hint")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        {liabilityRefreshFailed && (
          <p role="alert" className="mb-3 text-sm text-muted-foreground">
            {tx("hr.refreshFailed")}
          </p>
        )}
        {liabilityPending ? (
          <p role="status" className="text-muted-foreground">
            {tx("hr.loading")}
          </p>
        ) : liabilityLoadFailed ? (
          <LoadErrorState
            error={liabilityError}
            onRetry={() => void refetchLiability()}
            testId="payroll-load-error"
          />
        ) : liability.funds.length === 0 ? (
          <EmptyState size="sm" title={tx("hr.pension.empty")} />
        ) : (
          <>
            {/* Below 768px: stacked row-cards (line 1 fund + outstanding, line 2 accrued & paid, actions). */}
            <ul className="divide-hairline md:hidden" data-testid="mobile-pension-liability-list">
              {liability.funds.map((f) => (
                <li key={f.fund} className="space-y-2 py-3 first:pt-0 last:pb-0">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                    <p className="min-w-0 text-sm font-medium text-foreground">
                      {tx(`hr.pension.fund.${f.fund}`)}
                    </p>
                    <div className="shrink-0 text-end">
                      <span className="me-1.5 text-caption text-muted-foreground">
                        {tx("hr.pension.outstanding")}:
                      </span>
                      <Money
                        amount={Number(f.outstanding)}
                        currency="AED"
                        className="text-sm font-semibold text-foreground"
                      />
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-muted-foreground">
                    <span>
                      {tx("hr.pension.accrued")}:{" "}
                      <Money amount={Number(f.accrued)} currency="AED" />
                    </span>
                    <span>
                      {tx("hr.pension.paidCol")}: <Money amount={Number(f.paid)} currency="AED" />
                    </span>
                  </div>
                  <div className="flex items-center justify-end">
                    {renderPayButton(f, "mobile-")}
                  </div>
                </li>
              ))}
            </ul>
            <div className="hidden overflow-x-auto md:block">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{tx("hr.pension.fund")}</TableHead>
                    <TableHead data-numeric>{tx("hr.pension.accrued")}</TableHead>
                    <TableHead data-numeric>{tx("hr.pension.paidCol")}</TableHead>
                    <TableHead data-numeric>{tx("hr.pension.outstanding")}</TableHead>
                    <TableHead data-numeric>{tx("hr.actions")}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {liability.funds.map((f) => (
                    <TableRow key={f.fund}>
                      <TableCell className="font-medium">
                        {tx(`hr.pension.fund.${f.fund}`)}
                      </TableCell>
                      <MoneyCell amount={Number(f.accrued)} currency="AED" />
                      <MoneyCell amount={Number(f.paid)} currency="AED" />
                      <MoneyCell amount={Number(f.outstanding)} currency="AED" />
                      <TableCell data-numeric>{renderPayButton(f)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </>
        )}

        {payments.length > 0 && (
          <div>
            <h3 className="mb-2 text-sm font-semibold">{tx("hr.pension.history")}</h3>
            {/* Below 768px: stacked row-cards (line 1 fund + amount, line 2 date, reference & status, actions). */}
            <ul className="divide-hairline md:hidden" data-testid="mobile-pension-payment-list">
              {payments.map((p) => (
                <li key={p.id} className="space-y-2 py-3 first:pt-0 last:pb-0">
                  <div className="flex items-baseline justify-between gap-3">
                    <p className="min-w-0 truncate text-sm font-medium text-foreground">
                      {tx(`hr.pension.fund.${p.fund}`)}
                    </p>
                    <div className="shrink-0 text-end">
                      <span className="me-1.5 text-caption text-muted-foreground">
                        {tx("hr.pension.amount")}:
                      </span>
                      <Money
                        amount={Number(p.amount)}
                        currency="AED"
                        className="text-sm font-semibold text-foreground"
                      />
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-muted-foreground">
                    <span className="tabular-nums">{formatDate(p.payment_date, locale)}</span>
                    {(p.reference ?? p.entry_number) && (
                      <>
                        <span aria-hidden>·</span>
                        <span dir="auto">{p.reference ?? p.entry_number}</span>
                      </>
                    )}
                    <StatusBadge status={p.status} />
                  </div>
                  {p.status === "posted" && (
                    <div className="flex items-center justify-end">
                      {renderReverseButton(p, "mobile-")}
                    </div>
                  )}
                </li>
              ))}
            </ul>
            <div className="hidden overflow-x-auto md:block">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{tx("hr.paymentDate")}</TableHead>
                    <TableHead>{tx("hr.pension.fund")}</TableHead>
                    <TableHead>{tx("hr.pension.reference")}</TableHead>
                    <TableHead data-numeric>{tx("hr.pension.amount")}</TableHead>
                    <TableHead>{tx("hr.statusLabel")}</TableHead>
                    <TableHead data-numeric>{tx("hr.actions")}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {payments.map((p) => (
                    <TableRow key={p.id}>
                      <TableCell data-nowrap>{formatDate(p.payment_date, locale)}</TableCell>
                      <TableCell>{tx(`hr.pension.fund.${p.fund}`)}</TableCell>
                      <TableCell dir="auto">{p.reference ?? p.entry_number ?? "—"}</TableCell>
                      <MoneyCell amount={Number(p.amount)} currency="AED" />
                      <TableCell>
                        <StatusBadge status={p.status} />
                      </TableCell>
                      <TableCell data-numeric>{renderReverseButton(p)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </div>
        )}
      </CardContent>

      <Dialog open={!!reversing} onOpenChange={(o) => !o && setReversing(null)}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>{tx("hr.pension.reverse")}</DialogTitle>
            <div className="flex items-start gap-1.5">
              <DialogDescription>{tx("hr.reverseHint")}</DialogDescription>
              <TooltipProvider>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      aria-label={tx("hr.accountingEntry")}
                      className="mt-0.5 inline-flex shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <Info className="h-3.5 w-3.5" aria-hidden />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>{tx("hr.reverseEntry")}</TooltipContent>
                </Tooltip>
              </TooltipProvider>
            </div>
          </DialogHeader>
          {reversing && (
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
              <dt className="text-muted-foreground">{tx("hr.pension.fund")}</dt>
              <dd data-testid="reverse-pension-fund">{tx(`hr.pension.fund.${reversing.fund}`)}</dd>
              <dt className="text-muted-foreground">{tx("hr.paymentDate")}</dt>
              <dd data-testid="reverse-pension-date">
                {formatDate(reversing.payment_date, locale)}
              </dd>
              <dt className="text-muted-foreground">{tx("hr.pension.amount")}</dt>
              <dd data-testid="reverse-pension-amount">
                <Money amount={Number(reversing.amount)} currency="AED" />
              </dd>
              {reversing.reference && (
                <>
                  <dt className="text-muted-foreground">{tx("hr.pension.reference")}</dt>
                  <dd dir="auto" data-testid="reverse-pension-reference">
                    {reversing.reference}
                  </dd>
                </>
              )}
            </dl>
          )}
          <FormActions>
            <Button type="button" variant="outline" onClick={() => setReversing(null)}>
              {tx("hr.cancel")}
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={readOnly || !can("payroll.approve") || reverse.isPending}
              onClick={() => reversing && reverse.mutate(reversing.id)}
              data-testid="button-confirm-reverse-pension"
            >
              {tx("hr.confirm")}
            </Button>
          </FormActions>
        </DialogContent>
      </Dialog>

      <Dialog open={!!paying} onOpenChange={(o) => !o && setPaying(null)}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>
              {paying
                ? tx("hr.pension.payTitle", { fund: tx(`hr.pension.fund.${paying.fund}`) })
                : ""}
            </DialogTitle>
            <div className="flex items-start gap-1.5">
              <DialogDescription>{tx("hr.pension.payHint")}</DialogDescription>
              <TooltipProvider>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      aria-label={tx("hr.accountingEntry")}
                      className="mt-0.5 inline-flex shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <Info className="h-3.5 w-3.5" aria-hidden />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>{tx("hr.pension.payEntry")}</TooltipContent>
                </Tooltip>
              </TooltipProvider>
            </div>
          </DialogHeader>
          <form
            className="space-y-6"
            onSubmit={(e) => {
              e.preventDefault();
              if (!account || !amount || pay.isPending || !can("payroll.approve")) return;
              pay.mutate();
            }}
          >
            <FormGrid cols={1}>
              <Field id="pension-amount" label={tx("hr.pension.amount")} required>
                <Input
                  inputMode="decimal"
                  dir="ltr"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                />
              </Field>
              <Field id="pension-account" label={tx("hr.paymentAccount")} required>
                <Select value={account || undefined} onValueChange={setAccount}>
                  <SelectTrigger id="pension-account">
                    <SelectValue placeholder={tx("hr.select")} />
                  </SelectTrigger>
                  <SelectContent>
                    {bankAccounts.map((a) => (
                      <SelectItem key={a.id} value={a.id}>
                        {accountDisplayName(a, locale)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field id="pension-date" label={tx("hr.paymentDate")} required>
                <DatePicker value={date} onChange={setDate} />
              </Field>
              <Field id="pension-ref" label={tx("hr.pension.reference")}>
                <Input
                  dir="auto"
                  value={reference}
                  onChange={(e) => setReference(e.target.value)}
                />
              </Field>
            </FormGrid>
            <FormActions>
              <Button type="button" variant="outline" onClick={() => setPaying(null)}>
                {tx("hr.cancel")}
              </Button>
              <Button
                type="submit"
                disabled={readOnly || !account || !amount || pay.isPending}
                {...gate("payroll.approve")}
              >
                {tx("hr.pension.pay")}
              </Button>
            </FormActions>
          </form>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
