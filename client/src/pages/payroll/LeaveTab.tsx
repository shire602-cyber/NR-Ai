import { errorHeading } from "@/lib/error-heading";
import { useContext, useState } from "react";
import { TrialReadOnlyContext } from "@/lib/trial-access";
import { useCompanyPermission } from "@/hooks/useCompanyPermission";
import { EmptyState } from "@/components/ui/empty-state";
import { DatePicker } from "@/components/ui/date-picker";
import { useMutation, useQuery } from "@tanstack/react-query";
import { LoadErrorState } from "@/components/ui/load-error-state";
import { Check, Plus, X } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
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
import { apiRequest, queryClient } from "@/lib/queryClient";
import { dayOnly, errorMessage, useHr, type Employee } from "./shared";
import { StatusBadge } from "./StatusBadge";

interface LeaveType {
  id: string;
  code: string;
  name_en: string;
  name_ar: string | null;
  is_paid: boolean;
  annual_entitlement_days: string;
}

interface LeaveRequest {
  id: string;
  employee_name: string;
  leave_name_en: string;
  leave_name_ar: string | null;
  start_date: string;
  end_date: string;
  days: string;
  status: string;
  is_paid: boolean;
}

interface Balance {
  leaveTypeId: string;
  nameEn: string;
  nameAr: string | null;
  accrualMethod?: string;
  accruedDays: number;
  carriedInDays?: number;
  takenDays: number;
  pendingDays: number;
  balanceDays: number;
}

/** Leave balance cards; non-accruing types headline taken days, not a (zero) remaining balance. */
export function LeaveBalanceCards({
  balances,
  columnsClassName,
}: {
  balances: Balance[];
  columnsClassName: string;
}) {
  const { tx, locale } = useHr();
  const name = (en: string, ar: string | null) => (locale === "ar" && ar ? ar : en);
  return (
    <div className={columnsClassName}>
      {balances.map((b) => (
        <div key={b.leaveTypeId} className="space-y-1 rounded-lg border p-3">
          <div className="text-sm font-medium text-muted-foreground">
            {name(b.nameEn, b.nameAr)}
          </div>
          <div className="text-lg font-semibold tabular-nums text-foreground">
            {b.accrualMethod === "none"
              ? tx("hr.daysTaken", { days: b.takenDays })
              : tx("hr.daysRemaining", { days: b.balanceDays })}
          </div>
          <div className="text-xs tabular-nums text-muted-foreground">
            {tx("hr.balanceDetails", {
              accrued: b.accruedDays,
              taken: b.takenDays,
              pending: b.pendingDays,
            })}
            {(b.carriedInDays ?? 0) > 0 &&
              ` · ${tx("hr.carriedInDays", { days: b.carriedInDays ?? 0 })}`}
          </div>
        </div>
      ))}
    </div>
  );
}

export function LeaveTab({ companyId }: { companyId: string }) {
  const readOnly = useContext(TrialReadOnlyContext);
  const { can, gate } = useCompanyPermission();
  const decideGate: ReturnType<typeof gate> =
    can("payroll.manage") || can("payroll.approve") ? {} : gate("payroll.approve");
  const { tx, locale } = useHr();
  const { toast } = useToast();
  const reqKey = [`/api/companies/${companyId}/payroll/leave-requests`];
  const { data: employees = [] } = useQuery<Employee[]>({
    queryKey: [`/api/companies/${companyId}/employees`],
  });
  const { data: types = [] } = useQuery<LeaveType[]>({
    queryKey: [`/api/companies/${companyId}/payroll/leave-types`],
  });
  const {
    data: requests = [],
    isPending: requestsPending,
    isLoadingError: requestsLoadFailed,
    isRefetchError: requestsRefreshFailed,
    error: requestsError,
    refetch: refetchRequests,
  } = useQuery<LeaveRequest[]>({ queryKey: reqKey });
  const [createOpen, setCreateOpen] = useState(false);
  const [employeeId, setEmployeeId] = useState("");
  const [leaveTypeId, setLeaveTypeId] = useState("");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [days, setDays] = useState("");
  const { data: balances = [] } = useQuery<Balance[]>({
    queryKey: [`/api/employees/${employeeId}/leave-balances`],
    enabled: !!employeeId,
  });
  const selectedEmployee = employees.find((e) => e.id === employeeId);
  const name = (en: string, ar: string | null) => (locale === "ar" && ar ? ar : en);
  const fail = (err: unknown) =>
    toast({ title: errorHeading(err), description: errorMessage(err), variant: "destructive" });

  const create = useMutation({
    mutationFn: () =>
      apiRequest("POST", `/api/companies/${companyId}/payroll/leave-requests`, {
        employeeId,
        leaveTypeId,
        startDate,
        endDate,
        ...(days ? { days: Number(days) } : {}),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: reqKey });
      toast({ title: tx("hr.leaveRequested") });
      setStartDate("");
      setEndDate("");
      setDays("");
      setCreateOpen(false);
    },
    onError: fail,
  });

  const decide = useMutation({
    mutationFn: ({ id, decision }: { id: string; decision: "approve" | "reject" | "cancel" }) =>
      apiRequest("POST", `/api/companies/${companyId}/payroll/leave-requests/${id}/decision`, {
        decision,
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: reqKey });
      if (employeeId) {
        queryClient.invalidateQueries({
          queryKey: [`/api/employees/${employeeId}/leave-balances`],
        });
      }
    },
    onError: fail,
  });

  const renderBalanceCards = (columnsClassName: string) => (
    <LeaveBalanceCards balances={balances} columnsClassName={columnsClassName} />
  );

  /** Approve/reject/cancel controls: shared by the phone cards and the desktop table. */
  const leaveActions = (r: LeaveRequest, testIdPrefix = "") => (
    <>
      {r.status === "pending" && (
        <>
          <Button
            size="sm"
            {...decideGate}
            disabled={readOnly || decide.isPending || !!decideGate.disabled}
            data-testid={`${testIdPrefix}leave-approve-${r.id}`}
            onClick={() => decide.mutate({ id: r.id, decision: "approve" })}
          >
            <Check className="me-1 h-4 w-4" aria-hidden />
            {tx("hr.approve")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            {...decideGate}
            disabled={readOnly || decide.isPending || !!decideGate.disabled}
            data-testid={`${testIdPrefix}leave-reject-${r.id}`}
            onClick={() => decide.mutate({ id: r.id, decision: "reject" })}
          >
            <X className="me-1 h-4 w-4" aria-hidden />
            {tx("hr.reject")}
          </Button>
        </>
      )}
      {r.status === "approved" && (
        <Button
          size="sm"
          variant="ghost"
          {...decideGate}
          disabled={readOnly || decide.isPending || !!decideGate.disabled}
          data-testid={`${testIdPrefix}leave-cancel-${r.id}`}
          onClick={() => decide.mutate({ id: r.id, decision: "cancel" })}
        >
          {tx("hr.cancelLeave")}
        </Button>
      )}
    </>
  );

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
          <div>
            <CardTitle>{tx("hr.leaveRequests")}</CardTitle>
            <CardDescription>{tx("hr.leaveHint")}</CardDescription>
          </div>
          <Button onClick={() => setCreateOpen(true)} data-testid="button-new-leave-request">
            <Plus className="me-2 h-4 w-4" aria-hidden />
            {tx("hr.newLeaveRequest")}
          </Button>
        </CardHeader>
        <CardContent>
          {requestsRefreshFailed && (
            <p role="alert" className="mb-3 text-sm text-muted-foreground">
              {tx("hr.refreshFailed")}
            </p>
          )}
          {requestsPending ? (
            <p role="status" className="text-muted-foreground">
              {tx("hr.loading")}
            </p>
          ) : requestsLoadFailed ? (
            <LoadErrorState
              error={requestsError}
              onRetry={() => void refetchRequests()}
              testId="payroll-load-error"
            />
          ) : requests.length === 0 ? (
            <EmptyState size="sm" title={tx("hr.noLeaveRequests")} />
          ) : (
            <>
              {/* Below 768px: stacked row-cards (line 1 employee + status, line 2 type, dates & days, actions). */}
              <ul className="divide-hairline md:hidden" data-testid="mobile-leave-list">
                {requests.map((r) => (
                  <li key={r.id} className="space-y-2 py-3 first:pt-0 last:pb-0">
                    <div className="flex items-baseline justify-between gap-3">
                      <p className="min-w-0 truncate text-sm font-medium text-foreground">
                        {r.employee_name}
                      </p>
                      <div className="shrink-0">
                        <StatusBadge status={r.status} />
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-muted-foreground">
                      <span>{name(r.leave_name_en, r.leave_name_ar)}</span>
                      <span aria-hidden>·</span>
                      <span dir="ltr" className="tabular-nums">
                        {dayOnly(r.start_date)} → {dayOnly(r.end_date)}
                      </span>
                      <span aria-hidden>·</span>
                      <span>
                        {tx("hr.days")}: <span className="tabular-nums">{r.days}</span>
                      </span>
                    </div>
                    {(r.status === "pending" || r.status === "approved") && (
                      <div className="flex flex-wrap items-center justify-end gap-2">
                        {leaveActions(r, "mobile-")}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
              <div className="hidden overflow-x-auto md:block">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{tx("hr.employee")}</TableHead>
                      <TableHead>{tx("hr.leaveType")}</TableHead>
                      <TableHead>{tx("hr.dates")}</TableHead>
                      <TableHead>{tx("hr.days")}</TableHead>
                      <TableHead>{tx("hr.statusLabel")}</TableHead>
                      <TableHead data-numeric>{tx("hr.actions")}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {requests.map((r) => (
                      <TableRow key={r.id}>
                        <TableCell>{r.employee_name}</TableCell>
                        <TableCell>{name(r.leave_name_en, r.leave_name_ar)}</TableCell>
                        <TableCell>
                          {dayOnly(r.start_date)} → {dayOnly(r.end_date)}
                        </TableCell>
                        <TableCell>{r.days}</TableCell>
                        <TableCell>
                          <StatusBadge status={r.status} />
                        </TableCell>
                        <TableCell className="text-end space-x-1 rtl:space-x-reverse">
                          {leaveActions(r)}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {!createOpen && employeeId && balances.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>{tx("hr.leaveBalances")}</CardTitle>
            {selectedEmployee && <CardDescription>{selectedEmployee.full_name}</CardDescription>}
          </CardHeader>
          <CardContent>{renderBalanceCards("grid grid-cols-1 gap-3 md:grid-cols-3")}</CardContent>
        </Card>
      )}

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent size="md" data-testid="dialog-leave-request-form">
          <DialogHeader>
            <DialogTitle>{tx("hr.newLeaveRequest")}</DialogTitle>
            <DialogDescription>{tx("hr.leaveHint")}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="leave-employee">{tx("hr.employee")}</Label>
                <Select value={employeeId || undefined} onValueChange={setEmployeeId}>
                  <SelectTrigger id="leave-employee">
                    <SelectValue placeholder={tx("hr.select")} />
                  </SelectTrigger>
                  <SelectContent>
                    {employees
                      .filter((e) => e.status !== "terminated")
                      .map((e) => (
                        <SelectItem key={e.id} value={e.id}>
                          {e.full_name}
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label htmlFor="leave-type">{tx("hr.leaveType")}</Label>
                <Select value={leaveTypeId || undefined} onValueChange={setLeaveTypeId}>
                  <SelectTrigger id="leave-type">
                    <SelectValue placeholder={tx("hr.select")} />
                  </SelectTrigger>
                  <SelectContent>
                    {types.map((t) => (
                      <SelectItem key={t.id} value={t.id}>
                        {name(t.name_en, t.name_ar)} · {tx(t.is_paid ? "hr.paid" : "hr.unpaid")}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label htmlFor="leave-start">{tx("hr.startDate")}</Label>
                <DatePicker
                  id="leave-start"
                  value={startDate}
                  onChange={(value) => setStartDate(value)}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="leave-end">{tx("hr.endDate")}</Label>
                <DatePicker
                  id="leave-end"
                  value={endDate}
                  onChange={(value) => setEndDate(value)}
                />
              </div>
              <div className="space-y-1 sm:col-span-2">
                <Label htmlFor="leave-days">{tx("hr.leaveDaysOptional")}</Label>
                <Input
                  id="leave-days"
                  inputMode="decimal"
                  value={days}
                  onChange={(e) => setDays(e.target.value)}
                />
              </div>
            </div>

            {employeeId && balances.length > 0 && (
              <div className="space-y-2 border-t pt-4">
                <h3 className="text-sm font-medium text-foreground">{tx("hr.leaveBalances")}</h3>
                {renderBalanceCards("grid grid-cols-1 gap-3 sm:grid-cols-2")}
              </div>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setCreateOpen(false)}>
              {tx("hr.cancel")}
            </Button>
            <Button
              type="button"
              onClick={() => create.mutate()}
              disabled={
                readOnly ||
                !employeeId ||
                !leaveTypeId ||
                !startDate ||
                !endDate ||
                create.isPending
              }
            >
              <Plus className="me-2 h-4 w-4" aria-hidden />
              {tx("hr.requestLeave")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
