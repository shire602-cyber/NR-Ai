/**
 * Practice workspace (W5-D, R15-11/12/14/15): recurring tasks, time + WIP and
 * billing, engagement letters, client links and FTA filing packs for the
 * caller's firm. All copy comes from client/src/locales/{en,ar}/firm.json.
 * Nothing here claims an email, e-signature or FTA submission that did not
 * happen — the API reports those as in-app / requires_external / manual.
 */
import { uaeToday } from "@shared/uae-date";
import { DatePicker } from "@/components/ui/date-picker";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "wouter";
import { useMutation, useQuery, type UseQueryResult } from "@tanstack/react-query";
import { CheckCircle2, CheckSquare, Loader2, Play, Square, XCircle } from "lucide-react";
import { T } from "@/components/layout/T";
import { PageHeader } from "@/components/ui/page-header";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { LoadErrorState } from "@/components/ui/load-error-state";
import { PausedReadNotice } from "@/components/ui/paused-read-notice";
import { StaleDataNotice } from "@/components/ui/stale-data-notice";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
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
import { useFirmPermissions } from "@/hooks/useFirmPermissions";
import { FIRM_UI_PERMISSIONS } from "@shared/access";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { queryReadState } from "@/lib/queryReadState";
import { formatMessage, translateNow, useTranslation } from "@/lib/i18n";
import { formatDate } from "@/lib/format-date";
import { formatMoneyText } from "@/lib/format-money";
import { SERVER_ERROR_NAMESPACES, serverErrorCopy } from "@/lib/validation-messages";
import { useConfirm } from "@/components/ConfirmDialog";
import { displayTaskTitle } from "./task-title";
import { isCurrentSelection, visiblePack, type FilingSelection } from "./filingSelection";

type Dict = Record<string, string>;

interface FirmClient {
  id: string;
  name: string;
}
interface FirmContextPayload {
  membership: {
    firm: { name: string } | null;
    role: string;
    permissions: string[];
  } | null;
}
interface FirmTaskRow {
  id: string;
  companyName: string;
  title: string;
  dueDate: string;
  status: string;
}
interface WipRow {
  companyId: string;
  companyName: string;
  unbilledMinutes: number;
  unratedMinutes?: number;
  wipValue: string;
  billedAmount: string;
  realisationRate: number | null;
}
interface ServiceInvoiceRow {
  id: string;
  companyId: string;
  invoiceNumber: string;
  dueDate: string;
  total: number;
  status: string;
}
interface BulkInvoiceResult {
  companyId: string;
  companyName: string;
  success: boolean;
  invoiceId?: string;
  invoiceNumber?: string;
  code?: string;
}
interface LetterRow {
  id: string;
  title: string;
  kind: string;
  status: string;
  feeAmount: number | null;
  acceptedName: string | null;
}
interface LinkRow {
  id: string;
  companyName: string | null;
  inviteeEmail: string | null;
  status: string;
}
interface FilingPack {
  trn: { value: string | null; formatValid: boolean; lookupUrl: string };
  submission: { note: { en: string; ar: string } };
  checklist: Array<{ key: string; label: string; done: boolean }>;
  exports: Array<{ key: string; label: string; href: string | null; available: boolean }>;
  filed: { filedOn: string; referenceNumber: string } | null;
}

const ROLE_KEYS: Dict = {
  firm_owner: "firm.roleFirmOwner",
  firm_admin: "firm.roleFirmAdmin",
  preparer: "firm.rolePreparer",
  reviewer: "firm.roleReviewer",
  viewer: "firm.roleViewer",
};
const TASK_STATUS_KEYS: Dict = {
  open: "firm.statusOpen",
  in_progress: "firm.statusInProgress",
  review: "firm.statusReview",
  done: "firm.statusDone",
  cancelled: "firm.statusCancelled",
};
const SERVICE_INVOICE_STATUS_KEYS: Dict = {
  draft: "firm.invoiceStatusDraft",
  sent: "firm.invoiceStatusSent",
  paid: "firm.invoiceStatusPaid",
  overdue: "firm.invoiceStatusOverdue",
  void: "firm.invoiceStatusVoid",
};
const LINK_STATUS_KEYS: Dict = {
  invited: "firm.linkInvited",
  active: "firm.linkActive",
  revoked: "firm.linkRevoked",
  declined: "firm.linkDeclined",
};

const today = () => uaeToday();

// Invalidate the concrete analytics queries FirmAnalytics uses (full-path keys).
const FIRM_ANALYTICS_KEYS = [
  "/api/firm/analytics/revenue",
  "/api/firm/analytics/utilization",
  "/api/firm/analytics/client-health-summary",
];
const invalidateFirmAnalytics = () =>
  Promise.all(FIRM_ANALYTICS_KEYS.map((key) => queryClient.invalidateQueries({ queryKey: [key] })));

function ClientPicker({
  clients,
  value,
  onChange,
  t,
}: {
  clients: FirmClient[];
  value: string;
  onChange: (v: string) => void;
  t: Dict;
}) {
  return (
    <div className="space-y-1">
      <Label>{t["firm.client"]}</Label>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger className="w-64" aria-label={t["firm.client"]}>
          <SelectValue placeholder={t["firm.selectClient"]} />
        </SelectTrigger>
        <SelectContent>
          {clients.map((c) => (
            <SelectItem key={c.id} value={c.id}>
              {c.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

function useNotify(t: Dict) {
  const { toast } = useToast();
  return {
    ok: (title: string) => toast({ title }),
    fail: (err: unknown) =>
      toast({
        variant: "destructive",
        title: t["firm.failed"],
        description: err instanceof Error ? err.message : undefined,
      }),
  };
}

function WorkspaceRead({
  query,
  section,
  children,
}: {
  query: Parameters<typeof queryReadState>[0] & {
    isPaused: boolean;
    refetch: UseQueryResult["refetch"];
  };
  section: string;
  children: ReactNode;
}) {
  const state = queryReadState(query);
  const onRetry = () => void query.refetch();
  const id = `firm-${section}`;
  if (state === "error") {
    return <LoadErrorState error={query.error} onRetry={onRetry} testId={`${id}-load-error`} />;
  }
  if (state === "pending") {
    return query.isPaused ? (
      <PausedReadNotice testId={`${id}-waiting`} />
    ) : (
      <p role="status" className="text-sm text-muted-foreground">
        <T k="common.loading" />
      </p>
    );
  }
  return (
    <div className="space-y-4">
      {query.isPaused ? (
        <PausedReadNotice cached testId={`${id}-paused-cached`} />
      ) : (
        state === "stale" && <StaleDataNotice onRetry={onRetry} testId={`${id}-stale`} />
      )}
      {children}
    </div>
  );
}

function TasksTab({ t, canWrite, locale }: { t: Dict; canWrite: boolean; locale: string }) {
  const notify = useNotify(t);
  const query = useQuery<{ tasks: FirmTaskRow[] }>({
    queryKey: ["/api/firm/tasks"],
  });
  const generate = useMutation({
    mutationFn: () => apiRequest("POST", "/api/firm/tasks/generate", {}),
    onSuccess: (res: { created: number }) => {
      notify.ok(formatMessage(t["firm.generatedTasks"], { count: res.created }));
      queryClient.invalidateQueries({ queryKey: ["/api/firm/tasks"] });
    },
    onError: notify.fail,
  });
  const setStatus = useMutation({
    mutationFn: ({ id, status }: { id: string; status: string }) =>
      apiRequest("PATCH", `/api/firm/tasks/${id}`, { status }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["/api/firm/tasks"] }),
    onError: notify.fail,
  });
  const tasks = query.data?.tasks ?? [];
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between">
        <CardTitle>{t["firm.tabTasks"]}</CardTitle>
        {canWrite && (
          <Button onClick={() => generate.mutate()} disabled={generate.isPending}>
            {t["firm.generateTasks"]}
          </Button>
        )}
      </CardHeader>
      <CardContent>
        <WorkspaceRead query={query} section="tasks">
          {tasks.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t["firm.noTasks"]}</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t["firm.client"]}</TableHead>
                  <TableHead>{t["firm.task"]}</TableHead>
                  <TableHead>{t["firm.dueDate"]}</TableHead>
                  <TableHead>{t["firm.status"]}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {tasks.map((task) => (
                  <TableRow key={task.id}>
                    <TableCell>{task.companyName}</TableCell>
                    <TableCell>{displayTaskTitle(task.title, t, locale)}</TableCell>
                    <TableCell className="whitespace-nowrap tabular-nums">
                      {formatDate(task.dueDate, locale)}
                    </TableCell>
                    <TableCell>
                      <Select
                        value={task.status}
                        disabled={!canWrite}
                        onValueChange={(status) => setStatus.mutate({ id: task.id, status })}
                      >
                        <SelectTrigger className="w-36" aria-label={t["firm.status"]}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {Object.entries(TASK_STATUS_KEYS).map(([value, key]) => (
                            <SelectItem key={value} value={value}>
                              {t[key]}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </WorkspaceRead>
      </CardContent>
    </Card>
  );
}

function BulkInvoicingDialog({ clients }: { clients: FirmClient[] }) {
  const { locale, t } = useTranslation(SERVER_ERROR_NAMESPACES);
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [serviceDescription, setServiceDescription] = useState("");
  const [amount, setAmount] = useState("");
  const [vatRate, setVatRate] = useState("0.05");
  const [results, setResults] = useState<BulkInvoiceResult[]>([]);
  const [isGenerating, setIsGenerating] = useState(false);

  const toggleAll = () => {
    if (selectedIds.size === clients.length) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(clients.map((c) => c.id)));
    }
  };

  const toggleClient = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const formatAed = (n: number) => formatMoneyText(n, "AED", locale);
  const numAmount = parseFloat(amount) || 0;
  const parsedVatRate = parseFloat(vatRate);
  const numVatRate = Number.isFinite(parsedVatRate) ? parsedVatRate : 0.05;
  const vatAmount = parseFloat((numAmount * numVatRate).toFixed(2));
  const total = numAmount + vatAmount;

  const generate = async () => {
    if (!serviceDescription.trim()) {
      toast({ variant: "destructive", title: t["bulkOperations.enterAServiceDescription"] });
      return;
    }
    if (numAmount <= 0) {
      toast({ variant: "destructive", title: t["bulkOperations.enterAValidAmount"] });
      return;
    }
    if (selectedIds.size === 0) {
      toast({ variant: "destructive", title: t["bulkOperations.selectAtLeastOneClient"] });
      return;
    }

    setIsGenerating(true);
    try {
      const data = await apiRequest("POST", "/api/firm/bulk/invoices", {
        companyIds: Array.from(selectedIds),
        serviceDescription: serviceDescription.trim(),
        amount: numAmount,
        vatRate: numVatRate,
      });
      setResults(data.results ?? []);
      const success = (data.results ?? []).filter((r: BulkInvoiceResult) => r.success).length;
      toast({ title: formatMessage(translateNow("toasts.generatedInvoiceS"), { success }) });
    } catch {
      toast({ variant: "destructive", title: t["bulkOperations.failedToGenerateInvoices"] });
    } finally {
      setIsGenerating(false);
    }
  };

  const allSelected = clients.length > 0 && selectedIds.size === clients.length;

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" data-testid="button-new-bulk-invoice">
          {t["firm.newBulkInvoice"]}
        </Button>
      </DialogTrigger>
      <DialogContent size="lg" data-testid="dialog-bulk-invoicing">
        <DialogHeader>
          <DialogTitle>{t["firm.newBulkInvoice"]}</DialogTitle>
          <DialogDescription>{t["bulkOperations.generateNraServiceInvoicesTo"]}</DialogDescription>
        </DialogHeader>

        <div className="space-y-6">
          <div className="grid md:grid-cols-2 gap-6">
            {/* Invoice details form */}
            <Card>
              <CardHeader>
                <CardTitle className="text-base">
                  <T k="pages.invoiceDetails" />
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                <div>
                  <Label>
                    <T k="pages.serviceDescription" />
                  </Label>
                  <Input
                    className="mt-1"
                    placeholder={t["firmOps.bulkServicePlaceholder"]}
                    value={serviceDescription}
                    onChange={(e) => setServiceDescription(e.target.value)}
                  />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <Label>{t["firmOps.bulkAmountExcl"]}</Label>
                    <Input
                      className="mt-1"
                      type="number"
                      min="0"
                      step="0.01"
                      placeholder="1500"
                      value={amount}
                      onChange={(e) => setAmount(e.target.value)}
                    />
                  </div>
                  <div>
                    <Label>
                      <T k="pages.vatRate" />
                    </Label>
                    <Select value={vatRate} onValueChange={setVatRate}>
                      <SelectTrigger className="mt-1">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="0.05">{t["firmOps.bulkVat5"]}</SelectItem>
                        <SelectItem value="0">{t["firmOps.bulkVat0"]}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                {numAmount > 0 && (
                  <div className="bg-muted/40 rounded-lg p-3 text-sm space-y-1">
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">
                        <T k="pages.subtotal" />
                      </span>
                      <span>{formatAed(numAmount)}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">
                        {t["vat"]} ({(numVatRate * 100).toFixed(0)}%)
                      </span>
                      <span>{formatAed(vatAmount)}</span>
                    </div>
                    <div className="flex justify-between font-semibold border-t pt-1">
                      <span>
                        <T k="pages.totalPerInvoice" />
                      </span>
                      <span>{formatAed(total)}</span>
                    </div>
                    {selectedIds.size > 0 && (
                      <div className="flex justify-between text-primary font-semibold pt-1">
                        <span>
                          {formatMessage(t["firmOps.bulkTotalClients"], {
                            count: selectedIds.size,
                          })}
                        </span>
                        <span>{formatAed(total * selectedIds.size)}</span>
                      </div>
                    )}
                  </div>
                )}
              </CardContent>
            </Card>

            {/* Client selector */}
            <Card>
              <CardHeader className="pb-3">
                <div className="flex items-center justify-between">
                  <CardTitle className="text-base">
                    <T k="pages.selectClients" />
                  </CardTitle>
                  <Button variant="ghost" size="sm" onClick={toggleAll}>
                    {allSelected ? (
                      <CheckSquare className="w-4 h-4 me-1" />
                    ) : (
                      <Square className="w-4 h-4 me-1" />
                    )}
                    {allSelected ? t["bulkOperations.deselectAll"] : t["pageLabels.selectAll"]}
                  </Button>
                </div>
              </CardHeader>
              <CardContent className="max-h-64 overflow-y-auto space-y-1 pe-2">
                {clients.map((client) => (
                  <button
                    key={client.id}
                    type="button"
                    aria-pressed={selectedIds.has(client.id)}
                    className={`flex w-full items-center gap-3 p-2 text-start focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring rounded-md cursor-pointer transition-colors ${
                      selectedIds.has(client.id) ? "bg-primary/10" : "hover:bg-muted/50"
                    }`}
                    onClick={() => toggleClient(client.id)}
                  >
                    {selectedIds.has(client.id) ? (
                      <CheckSquare className="w-4 h-4 text-primary flex-shrink-0" />
                    ) : (
                      <Square className="w-4 h-4 text-muted-foreground flex-shrink-0" />
                    )}
                    <span className="min-w-0 text-sm [overflow-wrap:anywhere]">{client.name}</span>
                  </button>
                ))}
              </CardContent>
            </Card>
          </div>

          {results.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">
                  <T k="pages.results" />
                </CardTitle>
              </CardHeader>
              <CardContent>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>
                        <T k="pages.company" />
                      </TableHead>
                      <TableHead>{t["firmOps.bulkInvoiceNumber"]}</TableHead>
                      <TableHead>
                        <T k="pages.status" />
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {results.map((r) => (
                      <TableRow key={r.companyId}>
                        <TableCell className="font-medium">{r.companyName}</TableCell>
                        <TableCell className="tabular-nums text-sm">
                          {r.invoiceNumber ?? "—"}
                        </TableCell>
                        <TableCell>
                          {r.success ? (
                            <Badge className="bg-success-subtle text-success">
                              <CheckCircle2 className="w-3 h-3 me-1" />
                              <T k="pages.created" />
                            </Badge>
                          ) : (
                            <Badge
                              variant="destructive"
                              title={
                                (r.code && serverErrorCopy(locale, r.code)) ||
                                t["bulkOperations.failedToGenerateInvoices"]
                              }
                            >
                              <XCircle className="w-3 h-3 me-1" />
                              <T k="pages.failed" />
                            </Badge>
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)}>
            <T k="pages.close" />
          </Button>
          <Button onClick={generate} disabled={isGenerating || selectedIds.size === 0}>
            {isGenerating ? (
              <Loader2 className="w-4 h-4 me-2 animate-spin" />
            ) : (
              <Play className="w-4 h-4 me-2" />
            )}
            {selectedIds.size > 0
              ? formatMessage(t["firmOps.bulkGenerate"], { count: selectedIds.size })
              : t["firmOps.bulkGenerateEmpty"]}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ServiceInvoicesCard({
  t,
  clients,
  canWrite,
  canBill,
  locale,
  created,
  onRowActed,
}: {
  t: Dict;
  clients: FirmClient[];
  canWrite: boolean;
  canBill: boolean;
  locale: string;
  created: { ids: string[]; numbers: string[] };
  /** Called after a lifecycle action succeeds on a row, so its "just created" highlight clears. */
  onRowActed: (id: string) => void;
}) {
  const notify = useNotify(t);
  const { confirm, confirmDialog } = useConfirm();
  const query = useQuery<{ invoices: ServiceInvoiceRow[] }>({
    queryKey: ["/api/firm/service-invoices"],
  });
  const names = new Map(clients.map((c) => [c.id, c.name]));
  const invoices = query.data?.invoices ?? [];
  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ["/api/firm/service-invoices"] });
    queryClient.invalidateQueries({ queryKey: ["/api/firm/wip"] });
    invalidateFirmAnalytics();
  };
  const act = useMutation({
    mutationFn: ({ id, action }: { id: string; action: "send" | "mark-paid" | "void" }) =>
      apiRequest("POST", `/api/firm/service-invoices/${id}/${action}`, {}),
    onSuccess: (_res, { id, action }) => {
      onRowActed(id);
      notify.ok(
        t[
          action === "send"
            ? "firm.invoiceSent"
            : action === "mark-paid"
              ? "firm.invoicePaid"
              : "firm.invoiceVoided"
        ]
      );
      refresh();
    },
    onError: notify.fail,
  });
  const voidInvoice = async (inv: ServiceInvoiceRow) => {
    const ok = await confirm({
      title: t["firm.voidInvoiceTitle"],
      description: formatMessage(t["firm.voidInvoiceConfirm"], { number: inv.invoiceNumber }),
      confirmLabel: t["firm.voidInvoice"],
    });
    if (ok) act.mutate({ id: inv.id, action: "void" });
  };
  return (
    <Card data-testid="service-invoices">
      <CardHeader className="flex flex-row items-center justify-between gap-2">
        <CardTitle>{t["firm.serviceInvoices"]}</CardTitle>
        {canWrite && <BulkInvoicingDialog clients={clients} />}
      </CardHeader>
      <CardContent>
        {created.numbers.length > 0 && (
          <p role="status" className="mb-3 text-sm" data-testid="service-invoices-created">
            {formatMessage(t["firm.invoicesCreatedNotice"], {
              numbers: created.numbers.join(", "),
            })}
          </p>
        )}
        <WorkspaceRead query={query} section="service-invoices">
          {invoices.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t["firm.noServiceInvoices"]}</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t["firm.invoiceNumber"]}</TableHead>
                  <TableHead>{t["firm.client"]}</TableHead>
                  <TableHead>{t["firm.invoiceTotal"]}</TableHead>
                  <TableHead>{t["firm.invoiceStatus"]}</TableHead>
                  <TableHead>{t["firm.invoiceDue"]}</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {invoices.map((inv) => (
                  <TableRow
                    key={inv.id}
                    data-testid={`service-invoice-${inv.id}`}
                    data-highlight={created.ids.includes(inv.id) ? "true" : undefined}
                    className={created.ids.includes(inv.id) ? "bg-primary/10" : undefined}
                  >
                    <TableCell>{inv.invoiceNumber}</TableCell>
                    <TableCell>{names.get(inv.companyId) ?? "—"}</TableCell>
                    <TableCell>
                      {formatMoneyText(inv.total, "AED", locale as "en" | "ar")}
                    </TableCell>
                    <TableCell>
                      <Badge variant="outline">
                        {t[SERVICE_INVOICE_STATUS_KEYS[inv.status] ?? ""] ?? inv.status}
                      </Badge>
                    </TableCell>
                    <TableCell>{formatDate(inv.dueDate, locale)}</TableCell>
                    <TableCell>
                      <div className="flex flex-wrap gap-2">
                        {canBill && inv.status === "draft" && (
                          <Button
                            size="sm"
                            onClick={() => act.mutate({ id: inv.id, action: "send" })}
                            disabled={act.isPending}
                          >
                            {t["firm.sendInvoice"]}
                          </Button>
                        )}
                        {canBill && (inv.status === "sent" || inv.status === "overdue") && (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => act.mutate({ id: inv.id, action: "mark-paid" })}
                            disabled={act.isPending}
                          >
                            {t["firm.markInvoicePaid"]}
                          </Button>
                        )}
                        {canBill &&
                          (inv.status === "draft" ||
                            inv.status === "sent" ||
                            inv.status === "overdue") && (
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => void voidInvoice(inv)}
                              disabled={act.isPending}
                            >
                              {t["firm.voidInvoice"]}
                            </Button>
                          )}
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </WorkspaceRead>
      </CardContent>
      {confirmDialog}
    </Card>
  );
}

function TimeTab({
  t,
  clients,
  canWrite,
  canBill,
  locale,
}: {
  t: Dict;
  clients: FirmClient[];
  canWrite: boolean;
  canBill: boolean;
  locale: string;
}) {
  const notify = useNotify(t);
  // Invoices created by the last bill-WIP or recurring run: highlighted in the list below.
  const [created, setCreated] = useState<{ ids: string[]; numbers: string[] }>({
    ids: [],
    numbers: [],
  });
  const [companyId, setCompanyId] = useState("");
  const [entryDate, setEntryDate] = useState(today());
  const [minutes, setMinutes] = useState("60");
  const [rate, setRate] = useState("");
  const [description, setDescription] = useState("");
  // Switching from one client clears the entry typed for it; the first pick keeps what was typed.
  const handleCompanyChange = (nextCompanyId: string) => {
    if (!nextCompanyId || nextCompanyId === companyId) return;
    if (companyId) {
      setRate("");
      setDescription("");
      setMinutes("60");
    }
    setCompanyId(nextCompanyId);
  };
  const query = useQuery<{ clients: WipRow[] }>({
    queryKey: ["/api/firm/wip"],
  });
  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ["/api/firm/wip"] });
    queryClient.invalidateQueries({ queryKey: ["/api/firm/service-invoices"] });
    invalidateFirmAnalytics();
  };
  const log = useMutation({
    mutationFn: () =>
      apiRequest("POST", "/api/firm/time-entries", {
        companyId,
        entryDate,
        minutes: Number(minutes),
        ...(rate ? { hourlyRate: Number(rate) } : {}),
        ...(description ? { description } : {}),
      }),
    onSuccess: () => {
      notify.ok(t["firm.timeLogged"]);
      refresh();
    },
    onError: notify.fail,
  });
  const bill = useMutation({
    mutationFn: (id: string) => apiRequest("POST", `/api/firm/clients/${id}/bill-wip`, {}),
    onSuccess: (res: { invoice?: { id: string; invoiceNumber: string } }) => {
      notify.ok(t["firm.wipBilled"]);
      if (res?.invoice) {
        setCreated({ ids: [res.invoice.id], numbers: [res.invoice.invoiceNumber] });
      }
      refresh();
    },
    onError: notify.fail,
  });
  const recurring = useMutation({
    mutationFn: () => apiRequest("POST", "/api/firm/billing/run-recurring", {}),
    onSuccess: (res: {
      created: number;
      invoices?: Array<{ id: string; invoiceNumber: string }>;
    }) => {
      notify.ok(formatMessage(t["firm.recurringBilled"], { count: res.created }));
      const made = res.invoices ?? [];
      setCreated({ ids: made.map((i) => i.id), numbers: made.map((i) => i.invoiceNumber) });
      refresh();
    },
    onError: notify.fail,
  });
  const rows = query.data?.clients ?? [];
  return (
    <div className="space-y-4">
      {canWrite && (
        <Card>
          <CardHeader>
            <CardTitle>{t["firm.logTime"]}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-wrap items-end gap-3">
            <ClientPicker
              clients={clients}
              value={companyId}
              onChange={handleCompanyChange}
              t={t}
            />
            <div className="space-y-1">
              <Label>{t["firm.entryDate"]}</Label>
              <DatePicker value={entryDate} onChange={(v) => setEntryDate(v)} />
            </div>
            <div className="space-y-1">
              <Label>{t["firm.minutes"]}</Label>
              <Input
                type="number"
                min={1}
                max={1440}
                value={minutes}
                onChange={(e) => setMinutes(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label>{t["firm.hourlyRate"]}</Label>
              <Input type="number" min={0} value={rate} onChange={(e) => setRate(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label>{t["firm.description"]}</Label>
              <Input value={description} onChange={(e) => setDescription(e.target.value)} />
            </div>
            <Button onClick={() => log.mutate()} disabled={!companyId || log.isPending}>
              {t["firm.logTime"]}
            </Button>
          </CardContent>
        </Card>
      )}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <CardTitle>{t["firm.wipTitle"]}</CardTitle>
          {canWrite && (
            <Button
              variant="outline"
              onClick={() => recurring.mutate()}
              disabled={recurring.isPending}
            >
              {t["firm.runRecurringBilling"]}
            </Button>
          )}
        </CardHeader>
        <CardContent>
          <WorkspaceRead query={query} section="wip">
            {rows.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t["firm.noWip"]}</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t["firm.client"]}</TableHead>
                    <TableHead>{t["firm.unbilledMinutes"]}</TableHead>
                    <TableHead>{t["firm.wipValue"]}</TableHead>
                    <TableHead>{t["firm.billedAmount"]}</TableHead>
                    <TableHead>{t["firm.realisation"]}</TableHead>
                    <TableHead />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((r) => (
                    <TableRow key={r.companyId}>
                      <TableCell>{r.companyName}</TableCell>
                      <TableCell>
                        {r.unbilledMinutes}
                        {(r.unratedMinutes ?? 0) > 0 && (
                          <div className="text-xs text-muted-foreground">
                            {t["firm.unratedMinutes"]}: {r.unratedMinutes}
                          </div>
                        )}
                      </TableCell>
                      <TableCell>{r.wipValue}</TableCell>
                      <TableCell>{r.billedAmount}</TableCell>
                      <TableCell>
                        {r.realisationRate === null
                          ? "—"
                          : `${Math.round(r.realisationRate * 100)}%`}
                      </TableCell>
                      <TableCell>
                        {canWrite && r.unbilledMinutes - (r.unratedMinutes ?? 0) > 0 && (
                          <Button
                            size="sm"
                            onClick={() => bill.mutate(r.companyId)}
                            disabled={bill.isPending}
                          >
                            {t["firm.billWip"]}
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </WorkspaceRead>
        </CardContent>
      </Card>
      <ServiceInvoicesCard
        t={t}
        clients={clients}
        canWrite={canWrite}
        canBill={canBill}
        locale={locale}
        created={created}
        onRowActed={(id) =>
          setCreated((prev) =>
            prev.ids.includes(id) ? { ...prev, ids: prev.ids.filter((x) => x !== id) } : prev
          )
        }
      />
    </div>
  );
}

function LettersTab({
  t,
  clients,
  canWrite,
}: {
  t: Dict;
  clients: FirmClient[];
  canWrite: boolean;
}) {
  const notify = useNotify(t);
  const [companyId, setCompanyId] = useState("");
  const [title, setTitle] = useState("");
  const [kind, setKind] = useState("engagement");
  const [fee, setFee] = useState("");
  const [cycle, setCycle] = useState("monthly");
  // Switching from one client clears the letter typed for it; the first pick keeps what was typed.
  const handleCompanyChange = (nextCompanyId: string) => {
    if (!nextCompanyId || nextCompanyId === companyId) return;
    if (companyId) {
      setTitle("");
      setKind("engagement");
      setFee("");
      setCycle("monthly");
    }
    setCompanyId(nextCompanyId);
  };
  const key = `/api/firm/clients/${companyId}/engagement-letters`;
  const options = {
    queryKey: [key],
    enabled: !!companyId,
    meta: { tenantScoped: true },
  };
  const query = useQuery<{ letters: LetterRow[] }>(options);
  const letters = query.data?.letters ?? [];
  const create = useMutation({
    mutationFn: () =>
      apiRequest("POST", key, {
        title,
        kind,
        billingCycle: cycle,
        ...(fee ? { feeAmount: Number(fee) } : {}),
      }),
    onSuccess: () => {
      notify.ok(t["firm.saved"]);
      setTitle("");
      queryClient.invalidateQueries({ queryKey: [key] });
    },
    onError: notify.fail,
  });
  const send = useMutation({
    mutationFn: (id: string) => apiRequest("POST", `/api/firm/engagement-letters/${id}/send`, {}),
    onSuccess: () => {
      notify.ok(t["firm.letterShared"]);
      queryClient.invalidateQueries({ queryKey: [key] });
    },
    onError: notify.fail,
  });
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t["firm.tabLetters"]}</CardTitle>
        <p className="text-sm text-muted-foreground">{t["firm.esignNote"]}</p>
      </CardHeader>
      <CardContent className="space-y-4">
        <ClientPicker clients={clients} value={companyId} onChange={handleCompanyChange} t={t} />
        {companyId && (
          <WorkspaceRead query={{ ...query, ...options }} section="letters">
            {canWrite && (
              <div className="flex flex-wrap items-end gap-3">
                <div className="space-y-1">
                  <Label>{t["firm.letterTitle"]}</Label>
                  <Input value={title} onChange={(e) => setTitle(e.target.value)} />
                </div>
                <div className="space-y-1">
                  <Label>{t["firm.letterKind"]}</Label>
                  <Select value={kind} onValueChange={setKind}>
                    <SelectTrigger className="w-44" aria-label={t["firm.letterKind"]}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="engagement">{t["firm.kindEngagement"]}</SelectItem>
                      <SelectItem value="proposal">{t["firm.kindProposal"]}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label>{t["firm.fee"]}</Label>
                  <Input
                    type="number"
                    min={0}
                    value={fee}
                    onChange={(e) => setFee(e.target.value)}
                  />
                </div>
                <div className="space-y-1">
                  <Label>{t["firm.billingCycle"]}</Label>
                  <Select value={cycle} onValueChange={setCycle}>
                    <SelectTrigger className="w-36" aria-label={t["firm.billingCycle"]}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="monthly">{t["firm.cycleMonthly"]}</SelectItem>
                      <SelectItem value="quarterly">{t["firm.cycleQuarterly"]}</SelectItem>
                      <SelectItem value="annually">{t["firm.cycleAnnually"]}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <Button onClick={() => create.mutate()} disabled={!title || create.isPending}>
                  {t["firm.createLetter"]}
                </Button>
              </div>
            )}
            {letters.length === 0 && (
              <p className="text-sm text-muted-foreground">{t["firm.noLetters"]}</p>
            )}
            {letters.map((l) => (
              <div key={l.id} className="flex items-center justify-between rounded border p-3">
                <div>
                  <div className="font-medium">{l.title}</div>
                  <div className="text-xs text-muted-foreground">
                    {l.kind === "proposal" ? t["firm.kindProposal"] : t["firm.kindEngagement"]}
                    {l.acceptedName
                      ? ` · ${formatMessage(t["firm.acceptedBy"], { name: l.acceptedName })}`
                      : ""}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <Badge variant="outline">{l.status}</Badge>
                  {canWrite && l.status === "draft" && (
                    <Button size="sm" onClick={() => send.mutate(l.id)} disabled={send.isPending}>
                      {t["firm.sendLetter"]}
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </WorkspaceRead>
        )}
      </CardContent>
    </Card>
  );
}

function FilingTab({
  t,
  clients,
  canWrite,
  locale,
}: {
  t: Dict;
  clients: FirmClient[];
  canWrite: boolean;
  locale: "en" | "ar";
}) {
  const notify = useNotify(t);
  const [companyId, setCompanyId] = useState("");
  const [filingType, setFilingType] = useState("vat201");
  const [periodStart, setPeriodStart] = useState("");
  const [periodEnd, setPeriodEnd] = useState("");
  const [loaded, setLoaded] = useState<{ selection: FilingSelection; pack: FilingPack } | null>(
    null
  );
  const [filedOn, setFiledOn] = useState(today());
  const [reference, setReference] = useState("");
  const selection: FilingSelection = { companyId, filingType, periodStart, periodEnd };
  // A pack is only shown for the selection it was loaded for: any selection change hides it.
  const pack = visiblePack(loaded, selection);
  // The latest selection, read by late responses so that A's answer never lands on B's screen.
  const selectionRef = useRef(selection);
  useEffect(() => {
    selectionRef.current = selection;
  });
  // Switching from one client clears the draft typed for it; the first pick keeps what was typed.
  const handleCompanyChange = (nextCompanyId: string) => {
    if (!nextCompanyId || nextCompanyId === companyId) return;
    if (companyId) {
      setReference("");
      setFiledOn(today());
    }
    setCompanyId(nextCompanyId);
  };
  const load = useMutation({
    mutationFn: async (sel: FilingSelection) =>
      (await apiRequest(
        "GET",
        `/api/firm/clients/${sel.companyId}/filing-pack?filingType=${sel.filingType}&periodStart=${sel.periodStart}&periodEnd=${sel.periodEnd}`
      )) as FilingPack,
    onSuccess: (res, sel) => {
      if (isCurrentSelection(sel, selectionRef.current)) setLoaded({ selection: sel, pack: res });
    },
    onError: notify.fail,
  });
  const record = useMutation({
    mutationFn: (vars: FilingSelection & { filedOn: string; referenceNumber: string }) =>
      apiRequest("POST", `/api/firm/clients/${vars.companyId}/filings`, {
        filingType: vars.filingType,
        periodStart: vars.periodStart,
        periodEnd: vars.periodEnd,
        filedOn: vars.filedOn,
        referenceNumber: vars.referenceNumber,
      }),
    onSuccess: (_res, vars) => {
      notify.ok(t["firm.filingRecorded"]);
      // Reload only the pack the filing was recorded for, and only while it is still on screen.
      if (!isCurrentSelection(vars, selectionRef.current)) return;
      load.mutate({
        companyId: vars.companyId,
        filingType: vars.filingType,
        periodStart: vars.periodStart,
        periodEnd: vars.periodEnd,
      });
    },
    onError: notify.fail,
  });
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t["firm.tabFiling"]}</CardTitle>
        <p className="text-sm text-muted-foreground">{t["firm.ftaManualNote"]}</p>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-end gap-3">
          <ClientPicker clients={clients} value={companyId} onChange={handleCompanyChange} t={t} />
          <div className="space-y-1">
            <Label>{t["firm.filingType"]}</Label>
            <Select
              value={filingType}
              onValueChange={(v) => {
                setFilingType(v);
                setReference("");
              }}
            >
              <SelectTrigger className="w-56" aria-label={t["firm.filingType"]}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="vat201">{t["firm.filingVat"]}</SelectItem>
                <SelectItem value="ct">{t["firm.filingCt"]}</SelectItem>
                <SelectItem value="faf">{t["firm.filingFaf"]}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <Label>{t["firm.periodStart"]}</Label>
            <DatePicker
              value={periodStart}
              onChange={(v) => {
                setPeriodStart(v);
                setReference("");
              }}
            />
          </div>
          <div className="space-y-1">
            <Label>{t["firm.periodEnd"]}</Label>
            <DatePicker
              value={periodEnd}
              onChange={(v) => {
                setPeriodEnd(v);
                setReference("");
              }}
            />
          </div>
          <Button
            onClick={() => load.mutate(selection)}
            disabled={!companyId || !periodStart || !periodEnd || load.isPending}
          >
            {t["firm.loadPack"]}
          </Button>
        </div>
        {pack && (
          <div className="space-y-3">
            <p className="text-sm">{pack.submission.note[locale]}</p>
            <div className="text-sm">
              <span className="font-medium">{t["firm.trnCheck"]}: </span>
              {pack.trn.value ?? "—"} ·{" "}
              {pack.trn.formatValid ? t["firm.trnValid"] : t["firm.trnInvalid"]} ·{" "}
              <a className="underline" href={pack.trn.lookupUrl} target="_blank" rel="noreferrer">
                {t["firm.ftaLookup"]}
              </a>
            </div>
            <div>
              <div className="font-medium">{t["firm.checklist"]}</div>
              <ul className="list-disc ps-6 text-sm">
                {pack.checklist.map((c) => (
                  <li key={c.key}>
                    {c.done ? "✓" : "○"} {c.label}
                  </li>
                ))}
              </ul>
            </div>
            <div>
              <div className="font-medium">{t["firm.exports"]}</div>
              <ul className="ps-2 text-sm">
                {pack.exports.map((e) => (
                  <li key={e.key}>
                    {e.label} ·{" "}
                    {e.available && e.href ? (
                      <a className="underline" href={e.href}>
                        {t["firm.download"]}
                      </a>
                    ) : (
                      t["firm.notAvailable"]
                    )}
                  </li>
                ))}
              </ul>
            </div>
            {pack.filed ? (
              <Badge>
                {formatMessage(t["firm.alreadyFiled"], {
                  date: pack.filed.filedOn,
                  ref: pack.filed.referenceNumber,
                })}
              </Badge>
            ) : (
              canWrite && (
                <div className="flex flex-wrap items-end gap-3">
                  <div className="space-y-1">
                    <Label>{t["firm.filedOn"]}</Label>
                    <DatePicker value={filedOn} onChange={(v) => setFiledOn(v)} />
                  </div>
                  <div className="space-y-1">
                    <Label>{t["firm.referenceNumber"]}</Label>
                    <Input value={reference} onChange={(e) => setReference(e.target.value)} />
                  </div>
                  <Button
                    onClick={() =>
                      record.mutate({
                        companyId,
                        filingType,
                        periodStart,
                        periodEnd,
                        filedOn,
                        referenceNumber: reference,
                      })
                    }
                    disabled={!reference || record.isPending}
                  >
                    {t["firm.recordFiling"]}
                  </Button>
                </div>
              )
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function LinksTab({ t, canWrite }: { t: Dict; canWrite: boolean }) {
  // `canWrite` is the firm.clients.link permission here (the routes require it, not "any write").
  const notify = useNotify(t);
  const [email, setEmail] = useState("");
  const query = useQuery<{ links: LinkRow[] }>({
    queryKey: ["/api/firm/client-links"],
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["/api/firm/client-links"] });
  const invite = useMutation({
    mutationFn: () => apiRequest("POST", "/api/firm/client-links", { inviteeEmail: email }),
    onSuccess: () => {
      notify.ok(t["firm.inviteCreated"]);
      setEmail("");
      refresh();
    },
    onError: notify.fail,
  });
  const end = useMutation({
    mutationFn: (id: string) => apiRequest("DELETE", `/api/firm/client-links/${id}`),
    onSuccess: refresh,
    onError: notify.fail,
  });
  const links = query.data?.links ?? [];
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t["firm.tabLinks"]}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {canWrite && (
          <div className="flex flex-wrap items-end gap-3">
            <div className="space-y-1">
              <Label htmlFor="firm-invitee-email">{t["firm.inviteeEmail"]}</Label>
              <Input
                id="firm-invitee-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>
            <Button onClick={() => invite.mutate()} disabled={!email || invite.isPending}>
              {t["firm.sendInvite"]}
            </Button>
          </div>
        )}
        <WorkspaceRead query={query} section="links">
          {links.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t["firm.noLinks"]}</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t["firm.client"]}</TableHead>
                  <TableHead>{t["firm.linkStatus"]}</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {links.map((l) => (
                  <TableRow key={l.id}>
                    <TableCell>{l.companyName ?? l.inviteeEmail}</TableCell>
                    <TableCell>
                      <Badge variant="outline">
                        {t[LINK_STATUS_KEYS[l.status] ?? ""] ?? l.status}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      {canWrite && (l.status === "active" || l.status === "invited") && (
                        <Button size="sm" variant="outline" onClick={() => end.mutate(l.id)}>
                          {t["firm.endLink"]}
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </WorkspaceRead>
      </CardContent>
    </Card>
  );
}

export default function PracticeWorkspace() {
  const { t, locale } = useTranslation();
  const dict = t as Dict;
  const { data: context } = useQuery<FirmContextPayload>({ queryKey: ["/api/firm/context"] });
  // Names only: the other tabs pick a client, they do not need the portfolio payload.
  const { data: clients = [] } = useQuery<FirmClient[]>({
    queryKey: ["/api/firm/clients?view=names"],
  });
  const membership = context?.membership ?? null;
  const { can } = useFirmPermissions();
  const canWrite = (membership?.permissions ?? []).some((p) => !p.endsWith(".read"));
  const canLink = can(FIRM_UI_PERMISSIONS.linkClient);
  const canBill = can(FIRM_UI_PERMISSIONS.manageBilling);
  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow={dict["firm.eyebrowFirm"]}
        title={dict["firm.practiceWorkspace"]}
        description={dict["firm.practiceSubtitle"]}
        actions={
          <Button asChild variant="outline" data-testid="link-bulk-tools">
            <Link href="/firm/bulk">{dict["shell.nav.bulkTools"]}</Link>
          </Button>
        }
      />
      {membership && (
        <div className="flex flex-wrap gap-3 text-sm">
          <span>
            {dict["firm.firmLabel"]}: {membership.firm?.name ?? "—"}
          </span>
          <Badge variant="secondary">
            {dict["firm.yourRole"]}: {dict[ROLE_KEYS[membership.role] ?? ""] ?? membership.role}
          </Badge>
          {!canWrite && <Badge variant="outline">{dict["firm.readOnly"]}</Badge>}
        </div>
      )}
      <Tabs defaultValue="tasks">
        <TabsList>
          <TabsTrigger value="tasks">{dict["firm.tabTasks"]}</TabsTrigger>
          <TabsTrigger value="time">{dict["firm.tabTime"]}</TabsTrigger>
          <TabsTrigger value="letters">{dict["firm.tabLetters"]}</TabsTrigger>
          <TabsTrigger value="filing">{dict["firm.tabFiling"]}</TabsTrigger>
          <TabsTrigger value="links">{dict["firm.tabLinks"]}</TabsTrigger>
        </TabsList>
        <TabsContent value="tasks">
          <TasksTab t={dict} canWrite={canWrite} locale={locale} />
        </TabsContent>
        <TabsContent value="time">
          <TimeTab
            t={dict}
            clients={clients}
            canWrite={canWrite}
            canBill={canBill}
            locale={locale}
          />
        </TabsContent>
        <TabsContent value="letters">
          <LettersTab t={dict} clients={clients} canWrite={canWrite} />
        </TabsContent>
        <TabsContent value="filing">
          <FilingTab t={dict} clients={clients} canWrite={canWrite} locale={locale} />
        </TabsContent>
        <TabsContent value="links">
          <LinksTab t={dict} canWrite={canLink} />
        </TabsContent>
      </Tabs>
    </div>
  );
}
