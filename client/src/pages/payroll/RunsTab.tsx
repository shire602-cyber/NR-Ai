import { uaeToday } from "@shared/uae-date";
import { errorHeading } from "@/lib/error-heading";
import { useCompanyPermission } from "@/hooks/useCompanyPermission";
import { useSubscription } from "@/hooks/useSubscription";
import { EmptyState } from "@/components/ui/empty-state";
import { DatePicker } from "@/components/ui/date-picker";
import { useState } from "react";
import {
  ErrorSummary,
  Field,
  FormActions,
  FormGrid,
  FormSection,
} from "@/components/ui/form-layout";
import { useFormGate } from "@/hooks/use-form-gate";
import { useMutation, useQuery } from "@tanstack/react-query";
import { LoadErrorState } from "@/components/ui/load-error-state";
import {
  Calculator,
  CheckCircle,
  ChevronLeft,
  Download,
  Eye,
  Plus,
  Undo2,
  Wallet,
} from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { AccountingEntryInfo, AccountOptionLabel } from "./AccountingEntryInfo";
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
import { useToast } from "@/hooks/use-toast";
import { ApiError, apiRequest, queryClient } from "@/lib/queryClient";
import { formatCurrency } from "@/lib/format";
import { Money, MoneyCell } from "@/components/ui/money";
import { RowActions, RowActionButton } from "@/components/ui/row-actions";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import {
  downloadFile,
  errorMessage,
  monthName,
  useHr,
  type PayrollItem,
  type PayrollRun,
  type SifIssue,
  type SifOmitted,
} from "./shared";
import { StatusBadge } from "./StatusBadge";
import { RunPayslips } from "./PayslipsTab";
import {
  defaultPaymentAccountId,
  postablePaymentAccounts,
  type BankAccountLike,
} from "@/lib/payment-accounts";
import { useCurrentUser } from "@/hooks/useCurrentUser";
import { canPerform, companyAccessQueryKey, type CompanyAccess } from "@/lib/auth";

interface Account {
  id: string;
  code: string;
  nameEn: string;
  type: string;
  subType?: string | null;
  isArchived?: boolean;
  isActive?: boolean;
}

export function RunsTab({ companyId }: { companyId: string }) {
  const { can, gate } = useCompanyPermission();
  const { canWrite } = useSubscription();
  const { tx, locale } = useHr();
  const { toast } = useToast();
  const runsKey = [`/api/companies/${companyId}/payroll-runs`];
  const {
    data: runs = [],
    isPending: runsPending,
    isLoadingError: runsLoadFailed,
    isRefetchError: runsRefreshFailed,
    error: runsError,
    refetch: refetchRuns,
  } = useQuery<PayrollRun[]>({ queryKey: runsKey });
  const { data: accounts = [] } = useQuery<Account[]>({
    queryKey: [`/api/companies/${companyId}/accounts`],
  });
  // X4 (J3): hide-with-reason the approve action for users who cannot approve.
  const { data: access } = useQuery<CompanyAccess>({
    queryKey: companyAccessQueryKey(companyId),
  });
  const { data: me } = useCurrentUser();
  const { data: payrollSettings } = useQuery<{ selfApprovalAllowed?: boolean }>({
    queryKey: [`/api/companies/${companyId}/payroll/settings`],
  });
  const isSodBlocked = (r: PayrollRun): boolean => {
    const preparer = r.calculated_by ?? r.created_by;
    return Boolean(me?.id && preparer === me.id && !payrollSettings?.selfApprovalAllowed);
  };
  const approveBlockedReason = (r: PayrollRun): string | null => {
    if (access && !canPerform(access, "payroll.approve")) return tx("hr.approveNeedsPermission");
    if (isSodBlocked(r)) return tx("hr.approveNeedsSecondPerson");
    return null;
  };
  const showSodHint = runs.some(
    (r) =>
      r.status === "calculated" &&
      !(access && !canPerform(access, "payroll.approve")) &&
      isSodBlocked(r)
  );
  const [viewing, setViewing] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [month, setMonth] = useState(String(Number(uaeToday().slice(5, 7))));
  const [year, setYear] = useState(uaeToday().slice(0, 4));
  const [payRun, setPayRun] = useState<PayrollRun | null>(null);
  const [payAccount, setPayAccount] = useState("");
  const [payDate, setPayDate] = useState(uaeToday());
  const [reverseRun, setReverseRun] = useState<{
    run: PayrollRun;
    action: "unpay" | "unapprove";
  } | null>(null);
  const [reason, setReason] = useState("");
  const runGate = useFormGate([{ id: "run-year", label: tx("hr.year"), invalid: !year.trim() }]);
  const [issues, setIssues] = useState<SifIssue[] | null>(null);
  const [omitted, setOmitted] = useState<SifOmitted[]>([]);
  // A4 (M10): the first run asks for each long-serving employee's opening gratuity provision.
  const [gratuityGap, setGratuityGap] = useState<{
    runId: string;
    asOf: string;
    employees: Array<{ employeeId: string; fullName: string; joinDate: string; amount: string }>;
  } | null>(null);

  const run = runs.find((r) => r.id === viewing) ?? null;
  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: runsKey });
    if (viewing) {
      queryClient.invalidateQueries({ queryKey: [`/api/payroll-runs/${viewing}/items`] });
      queryClient.invalidateQueries({
        queryKey: [`/api/payroll-runs/${viewing}/sif-prevalidation`],
      });
    }
  };
  const fail = (err: unknown) =>
    toast({ title: errorHeading(err), description: errorMessage(err), variant: "destructive" });

  const action = useMutation({
    mutationFn: ({ id, path, body }: { id: string; path: string; body?: unknown }) =>
      apiRequest("POST", `/api/payroll-runs/${id}/${path}`, body ?? {}),
    onSuccess: (_d, v) => {
      refresh();
      toast({ title: tx(`hr.done.${v.path}`) });
      setPayRun(null);
      setReverseRun(null);
    },
    onError: (err: unknown, v) => {
      const body = err instanceof ApiError ? err.body : undefined;
      if (body?.code === "OPENING_GRATUITY_REQUIRED") {
        const d = body.details as {
          asOf: string;
          employees: Array<{
            employeeId: string;
            fullName: string;
            joinDate: string;
            suggestedOpeningProvision: string;
          }>;
        };
        setGratuityGap({
          runId: v.id,
          asOf: d.asOf,
          employees: d.employees.map((e) => ({ ...e, amount: e.suggestedOpeningProvision })),
        });
        return;
      }
      fail(err);
    },
  });

  const saveOpening = useMutation({
    mutationFn: async () => {
      for (const e of gratuityGap!.employees) {
        await apiRequest("PATCH", `/api/employees/${e.employeeId}`, {
          openingGratuityProvision: e.amount,
          openingGratuityAsOf: gratuityGap!.asOf,
        });
      }
      // E2 (J3-r2): book the same opening provision in the ledger (Dr opening balance equity /
      // Cr gratuity provision) so month-end reconciles; nothing to book when every amount is 0.
      try {
        await apiRequest("POST", `/api/companies/${companyId}/payroll/opening-gratuity/book`, {});
      } catch (err) {
        const code = err instanceof ApiError ? (err.body as { code?: string } | null)?.code : null;
        if (code !== "OPENING_GRATUITY_NOTHING_TO_BOOK") throw err;
      }
      return apiRequest("POST", `/api/payroll-runs/${gratuityGap!.runId}/calculate`, {});
    },
    onSuccess: () => {
      refresh();
      queryClient.invalidateQueries({ queryKey: [`/api/companies/${companyId}/employees`] });
      setGratuityGap(null);
      toast({ title: tx("hr.done.calculate") });
    },
    onError: fail,
  });

  const create = useMutation({
    mutationFn: () =>
      apiRequest("POST", `/api/companies/${companyId}/payroll-runs`, {
        periodMonth: Number(month),
        periodYear: Number(year),
      }),
    onSuccess: () => {
      refresh();
      setCreateOpen(false);
      toast({ title: tx("hr.runCreated") });
    },
    onError: fail,
  });

  const downloadSif = async (r: PayrollRun) => {
    try {
      const path = `/api/payroll-runs/${r.id}/generate-sif`;
      // The omitted list is derived from the run's items, so it shows for a stored file too.
      const pre = (await apiRequest("GET", `/api/payroll-runs/${r.id}/sif-prevalidation`)) as {
        ready: boolean;
        issues: SifIssue[];
        omitted?: SifOmitted[];
      };
      if (can("payroll.manage") && canWrite("payroll")) {
        if (!pre.ready) {
          setIssues(pre.issues);
          setOmitted(pre.omitted ?? []);
          return;
        }
        await apiRequest("POST", path, {}, undefined, { queueWhenOffline: false });
        refresh();
      }
      await downloadFile(path, "payroll.SIF");
      toast({ title: tx("hr.sifDownloaded"), description: tx("hr.sifExternalNote") });
    } catch (err) {
      fail(err);
    }
  };

  // X5 (J1 D1): salaries are paid from a postable cash/bank leaf; the primary bank account's
  // GL is preselected.
  const bankAccounts = postablePaymentAccounts(accounts);
  const { data: managedBanks = [] } = useQuery<BankAccountLike[]>({
    queryKey: ["/api/companies", companyId, "bank-accounts"],
    enabled: !!companyId,
  });

  if (run) {
    return (
      <>
        <RunDetail
          run={run}
          onBack={() => setViewing(null)}
          onChanged={refresh}
          onSif={() => downloadSif(run)}
        />
        {/* The pre-validation report must show from the detail screen too (it was list-only). */}
        <SifIssuesDialog issues={issues} omitted={omitted} onClose={() => setIssues(null)} />
      </>
    );
  }

  /** One next-step action per run (outline); view, SIF and reversals stay quiet. Shared by the table and the phone cards. */
  const runActions = (r: PayrollRun) => (
    <div className="flex items-center justify-end gap-1">
      {["draft", "calculated", "reversed"].includes(r.status) && r.status !== "calculated" && (
        <Button
          size="sm"
          variant="outline"
          onClick={() => action.mutate({ id: r.id, path: "calculate" })}
          {...gate("payroll.manage")}
        >
          <Calculator className="me-1.5 h-4 w-4" aria-hidden />
          {tx("hr.calculate")}
        </Button>
      )}
      {r.status === "calculated" && (
        <Button
          size="sm"
          variant="outline"
          disabled={!!approveBlockedReason(r)}
          title={approveBlockedReason(r) ?? undefined}
          aria-describedby={approveBlockedReason(r) ? `approve-reason-${r.id}` : undefined}
          data-testid={`button-approve-run-${r.id}`}
          onClick={() => action.mutate({ id: r.id, path: "approve" })}
          {...gate("payroll.approve")}
        >
          <CheckCircle className="me-1.5 h-4 w-4" aria-hidden />
          {tx("hr.approve")}
        </Button>
      )}
      {r.status === "calculated" && approveBlockedReason(r) && (
        <span id={`approve-reason-${r.id}`} className="sr-only">
          {approveBlockedReason(r)}
        </span>
      )}
      {r.status === "approved" && (
        <Button
          size="sm"
          variant="outline"
          {...gate("payroll.manage")}
          onClick={() => {
            setPayAccount((cur) => cur || defaultPaymentAccountId(accounts, managedBanks));
            setPayRun(r);
          }}
        >
          <Wallet className="me-1.5 h-4 w-4" aria-hidden />
          {tx("hr.recordPayment")}
        </Button>
      )}
      <RowActions
        menu={
          r.status === "calculated" || r.status === "approved" || r.status === "paid" ? (
            <>
              {r.status === "calculated" && (
                <DropdownMenuItem
                  disabled={!can("payroll.manage")}
                  onSelect={() => action.mutate({ id: r.id, path: "calculate" })}
                >
                  <Calculator aria-hidden />
                  {tx("hr.calculate")}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onSelect={() => downloadSif(r)}>
                <Download aria-hidden />
                {tx("hr.downloadSif")}
              </DropdownMenuItem>
              {r.status === "approved" && (
                <DropdownMenuItem
                  disabled={!can("payroll.approve")}
                  onSelect={() => setReverseRun({ run: r, action: "unapprove" })}
                >
                  <Undo2 aria-hidden />
                  {tx("hr.unapprove")}
                </DropdownMenuItem>
              )}
              {r.status === "paid" && (
                <DropdownMenuItem
                  disabled={!can("payroll.approve")}
                  onSelect={() => setReverseRun({ run: r, action: "unpay" })}
                >
                  <Undo2 aria-hidden />
                  {tx("hr.unpay")}
                </DropdownMenuItem>
              )}
            </>
          ) : undefined
        }
      >
        <RowActionButton icon={Eye} label={tx("hr.view")} onClick={() => setViewing(r.id)} />
      </RowActions>
    </div>
  );

  return (
    <Card>
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
        <div>
          <CardTitle>{tx("hr.tab.runs")}</CardTitle>
          <CardDescription>{tx("hr.runsHint")}</CardDescription>
        </div>
        <Button
          onClick={() => setCreateOpen(true)}
          data-testid="button-new-run"
          {...gate("payroll.manage")}
        >
          <Plus className="me-2 h-4 w-4" />
          {tx("hr.newRun")}
        </Button>
      </CardHeader>
      <CardContent>
        {runsRefreshFailed && (
          <p role="alert" className="mb-3 text-sm text-muted-foreground">
            {tx("hr.refreshFailed")}
          </p>
        )}
        {runsPending ? (
          <p role="status" className="text-muted-foreground">
            {tx("hr.loading")}
          </p>
        ) : runsLoadFailed ? (
          <LoadErrorState
            error={runsError}
            onRetry={() => void refetchRuns()}
            testId="payroll-load-error"
          />
        ) : runs.length === 0 ? (
          <EmptyState size="sm" title={tx("hr.noRuns")} />
        ) : (
          <>
            {/* Below 768px: stacked row-cards (line 1 period + net, line 2 employees + status, actions). */}
            <ul className="divide-hairline md:hidden" data-testid="mobile-run-list">
              {runs.map((r) => (
                <li key={r.id} className="space-y-2 py-3 first:pt-0 last:pb-0">
                  <div className="flex items-baseline justify-between gap-3">
                    <p className="min-w-0 truncate text-sm font-medium text-foreground">
                      {monthName(r.period_month, locale)} {r.period_year}
                    </p>
                    <Money
                      amount={Number(r.total_net)}
                      currency="AED"
                      className="shrink-0 text-sm font-semibold text-foreground"
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-muted-foreground">
                    <span>
                      {tx("hr.employeesCount")}:{" "}
                      <span className="tabular-nums">{r.employee_count}</span>
                    </span>
                    <StatusBadge status={r.status} />
                    <StatusBadge status={r.wps_status} />
                  </div>
                  {runActions(r)}
                </li>
              ))}
            </ul>
            <div className="hidden overflow-x-auto md:block">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{tx("hr.period")}</TableHead>
                    <TableHead data-numeric>{tx("hr.employeesCount")}</TableHead>
                    <TableHead data-numeric>{tx("hr.totalNet")}</TableHead>
                    <TableHead>{tx("hr.statusLabel")}</TableHead>
                    <TableHead>{tx("hr.wpsStatus")}</TableHead>
                    <TableHead data-numeric>{tx("hr.actions")}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {runs.map((r) => (
                    <TableRow key={r.id}>
                      <TableCell className="font-medium" data-nowrap>
                        {monthName(r.period_month, locale)} {r.period_year}
                      </TableCell>
                      <TableCell data-numeric>{r.employee_count}</TableCell>
                      <MoneyCell amount={Number(r.total_net)} currency="AED" />
                      <TableCell>
                        <StatusBadge status={r.status} />
                      </TableCell>
                      <TableCell>
                        <StatusBadge status={r.wps_status} />
                      </TableCell>
                      <TableCell data-nowrap>
                        {/* One next-step action per run (outline); view, SIF and reversals stay quiet. */}
                        {runActions(r)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </>
        )}
        {showSodHint && (
          <p className="mt-3 text-xs text-muted-foreground">{tx("hr.approvalSodHint")}</p>
        )}
      </CardContent>

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent size="sm" data-testid="dialog-payroll-run-form">
          <DialogHeader>
            <DialogTitle>{tx("hr.newRun")}</DialogTitle>
            <DialogDescription>{tx("hr.newRunHint")}</DialogDescription>
          </DialogHeader>
          <form
            noValidate
            className="space-y-6"
            onSubmit={(e) => {
              e.preventDefault();
              if (create.isPending || !runGate.attempt()) return;
              create.mutate();
            }}
          >
            <ErrorSummary items={runGate.summary} />
            <FormSection title={tx("forms.section.period")}>
              <FormGrid>
                <Field id="run-month" label={tx("hr.month")} required>
                  <Select value={month} onValueChange={setMonth}>
                    <SelectTrigger id="run-month">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {Array.from({ length: 12 }, (_, i) => (
                        <SelectItem key={i + 1} value={String(i + 1)}>
                          {monthName(i + 1, locale)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
                <Field
                  id="run-year"
                  label={tx("hr.year")}
                  required
                  error={runGate.errorFor("run-year")}
                >
                  <Input
                    inputMode="numeric"
                    maxLength={4}
                    value={year}
                    onChange={(e) => setYear(e.target.value)}
                  />
                </Field>
              </FormGrid>
            </FormSection>
            <FormActions>
              <Button type="button" variant="outline" onClick={() => setCreateOpen(false)}>
                {tx("hr.cancel")}
              </Button>
              <Button
                type="submit"
                className="sm:min-w-28"
                disabled={!can("payroll.manage") || create.isPending}
              >
                {tx("hr.create")}
              </Button>
            </FormActions>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={!!payRun} onOpenChange={(o) => !o && setPayRun(null)}>
        <DialogContent
          size="sm"
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            document.getElementById("pay-account")?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>{tx("hr.recordPayment")}</DialogTitle>
            <div className="flex items-start gap-1.5">
              <DialogDescription>{tx("hr.recordPaymentHint")}</DialogDescription>
              <AccountingEntryInfo
                label={tx("hr.accountingEntry")}
                text={tx("hr.recordPaymentEntry")}
              />
            </div>
          </DialogHeader>
          <form
            className="space-y-6"
            onSubmit={(e) => {
              e.preventDefault();
              if (!payRun || !payAccount || action.isPending) return;
              action.mutate({
                id: payRun.id,
                path: "pay",
                body: { paymentAccountId: payAccount, paymentDate: payDate },
              });
            }}
          >
            <FormGrid cols={1}>
              <Field id="pay-account" label={tx("hr.paymentAccount")} required>
                <Select value={payAccount || undefined} onValueChange={setPayAccount}>
                  <SelectTrigger id="pay-account">
                    <SelectValue placeholder={tx("hr.select")} />
                  </SelectTrigger>
                  <SelectContent>
                    {bankAccounts.map((a) => (
                      <SelectItem key={a.id} value={a.id}>
                        <AccountOptionLabel account={a} locale={locale} />
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field id="pay-date" label={tx("hr.paymentDate")} required>
                <DatePicker value={payDate} onChange={(value) => setPayDate(value)} />
              </Field>
            </FormGrid>
            <FormActions>
              <Button type="button" variant="outline" onClick={() => setPayRun(null)}>
                {tx("hr.cancel")}
              </Button>
              <Button
                type="submit"
                disabled={!can("payroll.manage") || !payAccount || action.isPending}
              >
                {tx("hr.recordPayment")}
              </Button>
            </FormActions>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={!!reverseRun} onOpenChange={(o) => !o && setReverseRun(null)}>
        <DialogContent
          size="sm"
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            document.getElementById("rev-reason")?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {tx(reverseRun?.action === "unpay" ? "hr.unpay" : "hr.unapprove")}
            </DialogTitle>
            <div className="flex items-start gap-1.5">
              <DialogDescription>{tx("hr.reverseHint")}</DialogDescription>
              <AccountingEntryInfo label={tx("hr.accountingEntry")} text={tx("hr.reverseEntry")} />
            </div>
          </DialogHeader>
          <form
            className="space-y-6"
            onSubmit={(e) => {
              e.preventDefault();
              if (!reverseRun || !reason || action.isPending) return;
              action.mutate({ id: reverseRun.run.id, path: reverseRun.action, body: { reason } });
            }}
          >
            <Field id="rev-reason" label={tx("hr.reason")} required>
              <Input dir="auto" value={reason} onChange={(e) => setReason(e.target.value)} />
            </Field>
            <FormActions>
              <Button type="button" variant="outline" onClick={() => setReverseRun(null)}>
                {tx("hr.cancel")}
              </Button>
              <Button
                type="submit"
                variant="destructive"
                disabled={!can("payroll.approve") || !reason || action.isPending}
              >
                {tx("hr.confirm")}
              </Button>
            </FormActions>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={!!gratuityGap} onOpenChange={(o) => !o && setGratuityGap(null)}>
        <DialogContent size="lg" data-testid="dialog-opening-gratuity">
          <DialogHeader>
            <DialogTitle>{tx("hr.openingGratuity.title")}</DialogTitle>
            <DialogDescription>
              {tx("hr.openingGratuity.hint", { date: gratuityGap?.asOf ?? "" })}
            </DialogDescription>
          </DialogHeader>
          <form
            className="space-y-6"
            onSubmit={(e) => {
              e.preventDefault();
              if (!saveOpening.isPending) saveOpening.mutate();
            }}
          >
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{tx("hr.field.fullName")}</TableHead>
                    <TableHead>{tx("hr.field.joinDate")}</TableHead>
                    <TableHead data-numeric>{tx("hr.openingGratuity.amount")}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {(gratuityGap?.employees ?? []).map((e, i) => (
                    <TableRow key={e.employeeId}>
                      <TableCell className="font-medium">{e.fullName}</TableCell>
                      <TableCell dir="ltr">{e.joinDate}</TableCell>
                      <TableCell data-numeric>
                        <Input
                          aria-label={tx("hr.openingGratuity.amount")}
                          inputMode="decimal"
                          dir="ltr"
                          className="ms-auto max-w-40"
                          value={e.amount}
                          onChange={(ev) =>
                            setGratuityGap((g) =>
                              g
                                ? {
                                    ...g,
                                    employees: g.employees.map((x, j) =>
                                      j === i ? { ...x, amount: ev.target.value } : x
                                    ),
                                  }
                                : g
                            )
                          }
                        />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
            <div className="flex items-start gap-1.5">
              <p className="text-xs text-muted-foreground">{tx("hr.openingGratuity.bookNote")}</p>
              <AccountingEntryInfo
                label={tx("hr.accountingEntry")}
                text={tx("hr.openingGratuity.bookEntry")}
              />
            </div>
            <FormActions>
              <Button type="button" variant="outline" onClick={() => setGratuityGap(null)}>
                {tx("hr.cancel")}
              </Button>
              <Button type="submit" disabled={!can("payroll.manage") || saveOpening.isPending}>
                {tx("hr.openingGratuity.save")}
              </Button>
            </FormActions>
          </form>
        </DialogContent>
      </Dialog>

      <SifIssuesDialog issues={issues} omitted={omitted} onClose={() => setIssues(null)} />
    </Card>
  );
}

/** Employees paid exactly zero, who are not in the SIF (T-1090). Shown wherever the SIF is. */
function SifOmittedNotice({ omitted }: { omitted: SifOmitted[] }) {
  const { tx } = useHr();
  if (omitted.length === 0) return null;
  return (
    <div
      role="status"
      data-testid="sif-omitted-notice"
      className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm"
    >
      <p className="font-medium">{tx("hr.sifOmittedTitle")}</p>
      <p className="text-muted-foreground">
        {tx("hr.sifOmittedBody", { names: omitted.map((o) => o.employeeName).join(", ") })}
      </p>
    </div>
  );
}

export function SifIssuesDialog({
  issues,
  omitted = [],
  onClose,
}: {
  issues: SifIssue[] | null;
  omitted?: SifOmitted[];
  onClose: () => void;
}) {
  const { tx } = useHr();
  return (
    <Dialog open={!!issues} onOpenChange={(o) => !o && onClose()}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>{tx("hr.sifBlocked")}</DialogTitle>
          <DialogDescription>{tx("hr.sifBlockedHint")}</DialogDescription>
        </DialogHeader>
        <ul className="max-h-80 space-y-1 overflow-y-auto text-sm">
          {(issues ?? []).map((i, idx) => (
            <li key={idx} className="rounded border p-2">
              <span className="font-medium">{i.employeeName ?? tx("hr.employer")}</span>
              {" — "}
              {i.message}
            </li>
          ))}
        </ul>
        <SifOmittedNotice omitted={omitted} />
        <DialogFooter>
          <Button onClick={onClose}>{tx("hr.close")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function hasNonZero(v: string | number | null | undefined): boolean {
  const n = Number(v);
  return Number.isFinite(n) && n !== 0;
}

function RunDetail({
  run,
  onBack,
  onChanged,
  onSif,
}: {
  run: PayrollRun;
  onBack: () => void;
  onChanged: () => void;
  onSif: () => void;
}) {
  const { tx, locale } = useHr();
  const { toast } = useToast();
  const { data: items = [] } = useQuery<PayrollItem[]>({
    queryKey: [`/api/payroll-runs/${run.id}/items`],
  });
  // Employees paid zero are left out of the SIF; they stay visible here, not only in a toast.
  const { data: sifStatus } = useQuery<{ omitted?: SifOmitted[] }>({
    queryKey: [`/api/payroll-runs/${run.id}/sif-prevalidation`],
    enabled: ["calculated", "approved", "paid"].includes(run.status),
  });
  const [editing, setEditing] = useState<PayrollItem | null>(null);
  const [form, setForm] = useState<Record<string, string>>({});
  const { can } = useCompanyPermission();
  const canEdit = can("payroll.manage");
  const editable = canEdit && (run.status === "draft" || run.status === "calculated");

  const save = useMutation({
    mutationFn: () => {
      const body: Record<string, string | number> = {};
      for (const [k, v] of Object.entries(form))
        if (v !== "") body[k] = k === "deductionNotes" ? v : Number(v);
      return apiRequest("PATCH", `/api/payroll-items/${editing!.id}`, body);
    },
    onSuccess: () => {
      onChanged();
      setEditing(null);
      toast({ title: tx("hr.itemUpdated") });
    },
    onError: (err) =>
      toast({ title: errorHeading(err), description: errorMessage(err), variant: "destructive" }),
  });

  const fmt = (v: string) => formatCurrency(Number(v), "AED", locale);
  const showOvertime = items.some((i) => hasNonZero(i.overtime));
  const showUnpaidLeave = items.some(
    (i) => hasNonZero(i.unpaid_leave_days) || hasNonZero(i.unpaid_leave_deduction)
  );
  const showPension = items.some((i) => hasNonZero(i.pension_employee));
  const showDeductions = items.some((i) => hasNonZero(i.deductions));
  // Only a fund that has contribution rows in this run gets an export (the server lists one fund
  // per file; a null pension_fund counts as GPSSA, like the pension liability).
  const pensionFunds = (["gpssa", "adpf"] as const).filter((fund) =>
    items.some(
      (i) =>
        (i.pension_fund_resolved ?? i.pension_fund ?? "gpssa") === fund &&
        (hasNonZero(i.pension_employee) || hasNonZero(i.pension_employer))
    )
  );

  return (
    <Card>
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
        <div>
          <Button variant="ghost" size="sm" onClick={onBack} className="mb-2">
            <ChevronLeft className="me-1 h-4 w-4 rtl:rotate-180" />
            {tx("hr.back")}
          </Button>
          <CardTitle>
            {monthName(run.period_month, locale)} {run.period_year}
          </CardTitle>
          <CardDescription>
            <StatusBadge status={run.status} />
          </CardDescription>
        </div>
        <div className="flex flex-wrap gap-2">
          {["calculated", "approved", "paid"].includes(run.status) && (
            <Button variant="outline" size="sm" onClick={onSif}>
              <Download className="me-1 h-4 w-4" />
              {tx("hr.downloadSif")}
            </Button>
          )}
          {["approved", "paid"].includes(run.status) &&
            pensionFunds.map((fund) => (
              <Button
                key={fund}
                variant="outline"
                size="sm"
                data-testid={`button-pension-export-${fund}`}
                onClick={() =>
                  downloadFile(
                    `/api/payroll-runs/${run.id}/gpssa-export?fund=${fund}`,
                    `${fund}.csv`
                  ).catch((err) =>
                    toast({
                      title: errorHeading(err),
                      description: errorMessage(err),
                      variant: "destructive",
                    })
                  )
                }
              >
                <Download className="me-1 h-4 w-4" />
                {tx(fund === "adpf" ? "hr.adpfExport" : "hr.gpssaExport")}
              </Button>
            ))}
        </div>
      </CardHeader>
      <CardContent className="space-y-6">
        <SifOmittedNotice omitted={sifStatus?.omitted ?? []} />
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{tx("hr.field.fullName")}</TableHead>
                <TableHead data-numeric>{tx("hr.field.basicSalary")}</TableHead>
                <TableHead data-numeric>{tx("hr.allowances")}</TableHead>
                {showOvertime && <TableHead data-numeric>{tx("hr.overtime")}</TableHead>}
                {showUnpaidLeave && <TableHead data-numeric>{tx("hr.unpaidLeave")}</TableHead>}
                {showPension && <TableHead data-numeric>{tx("hr.pension")}</TableHead>}
                {showDeductions && <TableHead data-numeric>{tx("hr.deductions")}</TableHead>}
                <TableHead data-numeric>{tx("hr.net")}</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((i) => (
                <TableRow key={i.id}>
                  <TableCell>{i.employee_name}</TableCell>
                  <TableCell data-numeric>
                    <Money amount={Number(i.basic_salary)} currency="AED" />
                  </TableCell>
                  <TableCell data-numeric>
                    {fmt(
                      String(
                        Number(i.housing_allowance) +
                          Number(i.transport_allowance) +
                          Number(i.other_allowance)
                      )
                    )}
                  </TableCell>
                  {showOvertime && (
                    <TableCell data-numeric>
                      <Money amount={Number(i.overtime)} currency="AED" />
                    </TableCell>
                  )}
                  {showUnpaidLeave && (
                    <TableCell data-numeric>
                      {Number(i.unpaid_leave_days) > 0
                        ? `${i.unpaid_leave_days} · ${fmt(i.unpaid_leave_deduction)}`
                        : "—"}
                    </TableCell>
                  )}
                  {showPension && (
                    <TableCell data-numeric>
                      <Money amount={Number(i.pension_employee)} currency="AED" />
                    </TableCell>
                  )}
                  {showDeductions && (
                    <TableCell data-numeric>
                      <Money amount={Number(i.deductions)} currency="AED" />
                    </TableCell>
                  )}
                  <TableCell data-numeric className="font-medium">
                    <Money amount={Number(i.net_salary)} currency="AED" />
                  </TableCell>
                  <TableCell>
                    {editable && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          setEditing(i);
                          setForm({
                            overtimeHours: i.overtime_hours ?? "0",
                            deductions: i.deductions,
                            deductionNotes: i.deduction_notes ?? "",
                            unpaidLeaveDays: i.unpaid_leave_days,
                            paidLeaveDays: i.paid_leave_days,
                          });
                        }}
                      >
                        {tx("hr.edit")}
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
        {(run.status === "approved" || run.status === "paid") && (
          <div className="space-y-4 border-t pt-6">
            <div>
              <h3 className="text-base font-semibold">{tx("hr.tab.payslips")}</h3>
              <p className="text-sm text-muted-foreground">{tx("hr.payslipsHint")}</p>
            </div>
            <RunPayslips key={run.id} run={run} />
          </div>
        )}
      </CardContent>

      <Dialog open={!!editing} onOpenChange={(o) => !o && setEditing(null)}>
        <DialogContent size="md">
          <DialogHeader>
            <DialogTitle>{editing?.employee_name}</DialogTitle>
            <DialogDescription>{tx("hr.itemEditHint")}</DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-2 gap-3">
            {[
              ["overtimeHours", "hr.overtimeHours"],
              ["deductions", "hr.deductions"],
              ["unpaidLeaveDays", "hr.unpaidLeaveDays"],
              ["paidLeaveDays", "hr.paidLeaveDays"],
            ].map(([k, label]) => (
              <div key={k} className="space-y-1">
                <Label htmlFor={`item-${k}`}>{tx(label)}</Label>
                <Input
                  id={`item-${k}`}
                  inputMode="decimal"
                  value={form[k] ?? ""}
                  onChange={(e) => setForm({ ...form, [k]: e.target.value })}
                />
              </div>
            ))}
            <div className="col-span-2 space-y-1">
              <Label htmlFor="item-notes">{tx("hr.deductionNotes")}</Label>
              <Input
                id="item-notes"
                value={form.deductionNotes ?? ""}
                onChange={(e) => setForm({ ...form, deductionNotes: e.target.value })}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditing(null)}>
              {tx("hr.cancel")}
            </Button>
            <Button onClick={() => save.mutate()} disabled={!canEdit || save.isPending}>
              {tx("hr.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
