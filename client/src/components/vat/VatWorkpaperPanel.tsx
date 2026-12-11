import { useMemo, useState } from "react";
import { DatePicker } from "@/components/ui/date-picker";
import { parseCalendarDate } from "@/lib/format-date";
import { useTranslation, translateNow, formatMessage } from "@/lib/i18n";
import { useConfirm } from "@/components/ConfirmDialog";
import { useMutation, useQuery } from "@tanstack/react-query";
import { addDays } from "date-fns";
import {
  calendarDayKey,
  formatDate as formatDisplayDate,
  formatDateRange,
} from "@/lib/format-date";
import { Link } from "wouter";
import {
  AlertTriangle,
  BookOpen,
  Check,
  Download,
  Loader2,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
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
import { Textarea } from "@/components/ui/textarea";
import { T } from "@/components/layout/T";
import { useToast } from "@/hooks/use-toast";
import { useCompanyPermission } from "@/hooks/useCompanyPermission";
import { apiUrl } from "@/lib/api";
import { failedDownloadMessage } from "@/lib/validation-messages";
import { WorkpaperWarnings } from "@/components/vat/WorkpaperWarnings";
import { Money } from "@/components/ui/money";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { vatWorkpaperTiles } from "@/lib/vat-workpaper-tiles";
import { VatWorkpaperReadOnlyNote } from "@/components/vat/VatWorkpaperReadOnlyNote";
import { isWorkpaperReadOnly } from "@/lib/vat-workpaper-access";
import { resolveSelectedId } from "@/lib/selection";
import {
  defaultVatAmount,
  evaluateAmountExpression,
  evaluateAmountStrict,
  parseVatPasteRows,
  vatEmirates,
  vatIssueRows,
  vatRowHasBlockingIssue,
  vatRowImportPayload,
  vatRowCategories,
  vatRowCategoryLabel,
  type VatRowCategory,
} from "@/lib/vat-workpaper-grid";

interface VatWorkpaperSummary {
  id: string;
  companyId: string;
  companyName?: string | null;
  periodStart: string;
  periodEnd: string;
  dueDate: string;
  status: string;
  generatedVatReturnId: string | null;
  totalsSnapshot: Record<string, number>;
  updatedAt: string;
}

interface VatWorkpaperRow {
  id: string;
  rowCategory: VatRowCategory;
  vat201Box: string;
  invoiceNumber: string | null;
  documentDate: string | null;
  counterpartyName: string | null;
  counterpartyTrn: string | null;
  emirate: string | null;
  taxableAmount: number;
  vatAmount: number;
  adjustmentAmount: number;
  grossAmount: number;
  status: "draft" | "approved" | "excluded";
  sourceMethod: "manual" | "ocr" | "import" | "generated";
  notes: string | null;
  auditReason: string | null;
  journalEntryId: string | null;
}

interface VatWorkpaperDetail {
  workpaper: VatWorkpaperSummary;
  company: { id: string; name: string; trnVatNumber: string | null } | null;
  rows: VatWorkpaperRow[];
  totals: Record<string, number>;
  /** T-2022: server warnings ({ code, message }), shown localized (e.g. IMPORT_RECOVERY_MIRROR_OFF). */
  warnings?: Array<{ code: string; message: string }>;
  engineBox14PayableTax?: number | null;
  box14Difference?: number | null;
  engineCompanyOnly?: boolean;
  accessLevel?: string | null;
}

interface VatWorkpaperPanelProps {
  companyId: string | null | undefined;
  canGenerateVatReturn: boolean;
  defaultPeriodStart: Date;
  defaultPeriodEnd: Date;
  defaultEmirate?: string | null;
  onVatReturnGenerated?: () => void;
}

const STANDARD_VAT_CATEGORIES = new Set<VatRowCategory>([
  "standard_sale",
  "tourist_refund",
  "reverse_charge_output",
  "import",
  "import_adjustment",
  "standard_expense",
  "reverse_charge_input",
]);

const POSTABLE_LEDGER_CATEGORIES = new Set<VatRowCategory>([
  "standard_sale",
  "zero_rated_sale",
  "exempt_sale",
  "standard_expense",
  "reverse_charge_input",
  "import",
]);

function canPostVatWorkpaperRow(row: VatWorkpaperRow) {
  return (
    row.sourceMethod === "manual" &&
    row.status !== "excluded" &&
    !row.journalEntryId &&
    POSTABLE_LEDGER_CATEGORIES.has(row.rowCategory)
  );
}

function inputDate(value: string | Date | null | undefined) {
  if (!value) return "";
  // The calendar day of a stored period date, not the browser-zone instant (N1).
  return calendarDayKey(value);
}

function toMoney(value: unknown) {
  const parsed = evaluateAmountExpression(value as string | number | null | undefined);
  if (!Number.isFinite(parsed)) return 0;
  return Math.round(parsed * 100) / 100;
}

function defaultVatFor(category: VatRowCategory, amount: number) {
  return STANDARD_VAT_CATEGORIES.has(category) ? defaultVatAmount(toMoney(amount)) : 0;
}

function normalizeEmirateValue(value: string | null | undefined) {
  const normalized = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return vatEmirates.some((emirate) => emirate.value === normalized) ? normalized : "dubai";
}

/** Statuses the server treats as prepared or reviewed (normalizeWorkpaperStatus). */
const READY_FOR_RETURN = new Set(["prepared", "reviewed", "in_review", "ready", "generated"]);

export default function VatWorkpaperPanel({
  companyId,
  canGenerateVatReturn,
  defaultPeriodStart,
  defaultPeriodEnd,
  defaultEmirate,
  onVatReturnGenerated,
}: VatWorkpaperPanelProps) {
  const { t, locale } = useTranslation();
  const { confirm, confirmDialog } = useConfirm();
  const { toast } = useToast();
  // T-176: generating a return from a workpaper is tax.submit work on the server (T-134).
  const { gate, canRead } = useCompanyPermission();
  const taxSubmitGate = gate("tax.submit");
  const generateGate =
    "disabled" in taxSubmitGate && !canRead("tax.submit") && canRead("documents.write")
      ? { ...taxSubmitGate, title: t["components.vwGenerateNeedsTaxSubmit"] }
      : taxSubmitGate;
  // B14: every label in the reader's language (category, emirate, status).
  const categoryLabel = (value: string) =>
    t[`components.vwCategory.${value}`] ?? vatRowCategoryLabel(value);
  const emirateLabel = (value: string) => t[`invoices.emirate.${value}`] ?? value;
  const statusLabel = (value: string) => t[`components.vwStatus.${value}`] ?? value;
  const [pickedWorkpaperId, setSelectedWorkpaperId] = useState<string | null>(null);
  const [periodStart, setPeriodStart] = useState(inputDate(defaultPeriodStart));
  const [periodEnd, setPeriodEnd] = useState(inputDate(defaultPeriodEnd));
  const [pastedRows, setPastedRows] = useState("");
  const [rowForm, setRowForm] = useState({
    rowCategory: "standard_sale" as VatRowCategory,
    documentDate: "",
    counterpartyName: "",
    counterpartyTrn: "",
    invoiceNumber: "",
    emirate: normalizeEmirateValue(defaultEmirate),
    taxableAmount: "",
    vatAmount: "",
    grossAmount: "",
    notes: "",
  });

  const dueDate = useMemo(() => {
    if (!periodEnd) return "";
    // INTEGRATE-H: the period end is a calendar date (DF3 N1), never the browser zone's day.
    const parsed = parseCalendarDate(periodEnd);
    if (Number.isNaN(parsed.getTime())) return "";
    return inputDate(addDays(parsed, 28));
  }, [periodEnd]);

  const workpapersQuery = useQuery<{ workpapers: VatWorkpaperSummary[] }>({
    queryKey: ["/api/companies", companyId, "vat-workpapers"],
    enabled: !!companyId,
    queryFn: () => apiRequest("GET", `/api/companies/${companyId}/vat-workpapers`),
  });
  const workpapers = useMemo(
    () => workpapersQuery.data?.workpapers ?? [],
    [workpapersQuery.data?.workpapers]
  );
  // Default to the first workpaper whenever nothing (or a stale id) is picked.
  const selectedWorkpaperId = resolveSelectedId(pickedWorkpaperId, workpapers);
  // The server only generates a return from a prepared or reviewed workpaper (T-1119).
  const selectedStatus = workpapers.find((w) => w.id === selectedWorkpaperId)?.status;
  const readyForReturn = READY_FOR_RETURN.has(selectedStatus ?? "");

  const detailQuery = useQuery<VatWorkpaperDetail>({
    queryKey: ["/api/companies", companyId, "vat-workpapers", selectedWorkpaperId],
    enabled: !!companyId && !!selectedWorkpaperId,
    queryFn: () =>
      apiRequest("GET", `/api/companies/${companyId}/vat-workpapers/${selectedWorkpaperId}`),
  });

  const invalidateWorkpapers = () => {
    queryClient.invalidateQueries({ queryKey: ["/api/companies", companyId, "vat-workpapers"] });
    queryClient.invalidateQueries({
      queryKey: ["/api/companies", companyId, "vat-workpapers", selectedWorkpaperId],
    });
  };

  const resetRowForm = () => {
    setRowForm((form) => ({
      ...form,
      documentDate: "",
      counterpartyName: "",
      counterpartyTrn: "",
      invoiceNumber: "",
      taxableAmount: "",
      vatAmount: "",
      grossAmount: "",
      notes: "",
    }));
  };

  const createMutation = useMutation({
    mutationFn: async () => {
      const existing = workpapers.find(
        (workpaper) =>
          inputDate(workpaper.periodStart) === periodStart &&
          inputDate(workpaper.periodEnd) === periodEnd
      );
      if (existing) return existing;
      return apiRequest("POST", `/api/companies/${companyId}/vat-workpapers`, {
        periodStart,
        periodEnd,
        dueDate: dueDate || null,
      });
    },
    onSuccess: (workpaper: VatWorkpaperSummary) => {
      setSelectedWorkpaperId(workpaper.id);
      invalidateWorkpapers();
      toast({ title: translateNow("toasts.vatWorkpaperReady") });
    },
    onError: (error: any) =>
      toast({
        variant: "destructive",
        title: translateNow("toasts.couldNotCreateVatWorkpaper"),
        description: error?.message,
      }),
  });

  const rowPayload = () => ({
    rowCategory: rowForm.rowCategory,
    documentDate: rowForm.documentDate || null,
    counterpartyName: rowForm.counterpartyName || null,
    counterpartyTrn: rowForm.counterpartyTrn || null,
    invoiceNumber: rowForm.invoiceNumber || null,
    emirate: rowForm.emirate || null,
    taxableAmount: toMoney(rowForm.taxableAmount),
    vatAmount: toMoney(rowForm.vatAmount),
    grossAmount: toMoney(rowForm.grossAmount),
    status: "approved",
    sourceMethod: "manual",
    notes: rowForm.notes || null,
    auditReason: null,
  });

  const addRowMutation = useMutation({
    mutationFn: () => {
      if (manualAmountsInvalid) throw new Error(translateNow("components.vwAmountInvalid"));
      return apiRequest(
        "POST",
        `/api/companies/${companyId}/vat-workpapers/${selectedWorkpaperId}/rows`,
        rowPayload()
      );
    },
    onSuccess: () => {
      invalidateWorkpapers();
      resetRowForm();
    },
    onError: (error: any) =>
      toast({
        variant: "destructive",
        title: translateNow("toasts.couldNotAddVatRow"),
        description: error?.message,
      }),
  });

  const approveAllMutation = useMutation({
    mutationFn: () =>
      apiRequest(
        "POST",
        `/api/companies/${companyId}/vat-workpapers/${selectedWorkpaperId}/rows/bulk-status`,
        { to: "approved" }
      ),
    onSuccess: (result: { updated: number }) => {
      invalidateWorkpapers();
      toast({
        title: formatMessage(translateNow("toasts.draftRowsApproved"), { updated: result.updated }),
      });
    },
    onError: (error: any) =>
      toast({
        variant: "destructive",
        title: translateNow("toasts.couldNotApproveDraftRows"),
        description: error?.message,
      }),
  });

  const pullFromBooksMutation = useMutation({
    mutationFn: () =>
      apiRequest(
        "POST",
        `/api/companies/${companyId}/vat-workpapers/${selectedWorkpaperId}/pull-from-books`
      ),
    onSuccess: (result: { created: number }) => {
      invalidateWorkpapers();
      toast({
        title:
          result.created > 0
            ? formatMessage(translateNow("toasts.rowsPulledFromBooks"), { created: result.created })
            : translateNow("toasts.booksUpToDate"),
        description:
          result.created > 0
            ? translateNow("toasts.reviewDraftRowsBeforeVat")
            : translateNow("toasts.everyDocumentOnWorkpaper"),
      });
    },
    onError: (error: any) =>
      toast({
        variant: "destructive",
        title: translateNow("toasts.couldNotPullFromBooks"),
        description: error?.message,
      }),
  });

  const pastePreviewRows = useMemo(() => {
    if (!pastedRows.trim()) return [];
    // The form's category applies only when the paste has no category column.
    return parseVatPasteRows(pastedRows, rowForm.emirate, {
      fallbackCategory: rowForm.rowCategory,
    }).map((row) => {
      const taxableAmount = toMoney(row.taxableAmount);
      const vatAmount = row.vatAmount
        ? toMoney(row.vatAmount)
        : row.rowCategory
          ? defaultVatFor(row.rowCategory, taxableAmount)
          : 0;
      return {
        ...row,
        emirate: normalizeEmirateValue(row.emirate || rowForm.emirate),
        taxableAmount,
        vatAmount,
        grossAmount: row.grossAmount || toMoney(taxableAmount + vatAmount),
      };
    });
  }, [pastedRows, rowForm.emirate, rowForm.rowCategory]);

  const pasteBadAmountRows = vatIssueRows(pastePreviewRows, "invalid_amount");
  const pasteUnknownCategoryRows = vatIssueRows(pastePreviewRows, "unknown_category");
  const pasteBlocked = pastePreviewRows.some(vatRowHasBlockingIssue);

  const importRowsMutation = useMutation({
    mutationFn: () => {
      if (!selectedWorkpaperId) throw new Error(translateNow("components.vwSelectFirst"));
      if (pastePreviewRows.length === 0) throw new Error(translateNow("components.vwPasteFirst"));
      if (pasteBlocked) {
        throw new Error(
          [
            pasteBadAmountRows.length > 0
              ? formatMessage(translateNow("components.vwPasteBadAmounts"), {
                  rows: pasteBadAmountRows.join(", "),
                })
              : "",
            pasteUnknownCategoryRows.length > 0
              ? formatMessage(translateNow("components.vwPasteUnknownCategory"), {
                  rows: pasteUnknownCategoryRows.join(", "),
                })
              : "",
          ]
            .filter(Boolean)
            .join(" ")
        );
      }
      // The bulk body is strict: send only the row fields, not the parse issues.
      return apiRequest(
        "POST",
        `/api/companies/${companyId}/vat-workpapers/${selectedWorkpaperId}/rows/bulk`,
        { rows: pastePreviewRows.map(vatRowImportPayload) }
      );
    },
    onSuccess: (result: { created: number }) => {
      invalidateWorkpapers();
      setPastedRows("");
      toast({
        title: formatMessage(translateNow("toasts.vatRowsImported"), { created: result.created }),
      });
    },
    onError: (error: any) =>
      toast({
        variant: "destructive",
        title: translateNow("toasts.couldNotImportPastedRows"),
        description: error?.message,
      }),
  });

  const postRowMutation = useMutation({
    mutationFn: (rowId: string) => {
      if (!selectedWorkpaperId) throw new Error(translateNow("components.vwSelectFirst"));
      return apiRequest(
        "POST",
        `/api/companies/${companyId}/vat-workpapers/${selectedWorkpaperId}/rows/${rowId}/post`
      );
    },
    onSuccess: () => {
      invalidateWorkpapers();
      toast({ title: translateNow("toasts.vatRowPostedToLedger") });
    },
    onError: (error: any) =>
      toast({
        variant: "destructive",
        title: translateNow("toasts.couldNotPostVatRow"),
        description: error?.message,
      }),
  });

  const deleteRowMutation = useMutation({
    mutationFn: (rowId: string) => {
      if (!selectedWorkpaperId) throw new Error(translateNow("components.vwSelectFirst"));
      return apiRequest(
        "DELETE",
        `/api/companies/${companyId}/vat-workpapers/${selectedWorkpaperId}/rows/${rowId}`
      );
    },
    onSuccess: () => {
      invalidateWorkpapers();
      toast({ title: translateNow("toasts.vatRowRemoved") });
    },
    onError: (error: any) =>
      toast({
        variant: "destructive",
        title: translateNow("toasts.couldNotRemoveVatRow"),
        description: error?.message,
      }),
  });

  const generateReturnMutation = useMutation({
    mutationFn: () =>
      apiRequest(
        "POST",
        `/api/companies/${companyId}/vat-workpapers/${selectedWorkpaperId}/generate-return`
      ),
    onSuccess: () => {
      invalidateWorkpapers();
      queryClient.invalidateQueries({ queryKey: ["/api/companies", companyId, "vat-returns"] });
      onVatReturnGenerated?.();
      toast({
        title: translateNow("toasts.vatReturnGenerated"),
        description: translateNow("toasts.theVat201DraftNowUsesApproved"),
      });
    },
    onError: (error: any) =>
      toast({
        variant: "destructive",
        title: translateNow("toasts.couldNotGenerateVatReturn"),
        description: error?.message,
      }),
  });

  const [exporting, setExporting] = useState(false);
  const downloadWorkbook = async () => {
    if (!companyId || !selectedWorkpaperId) return;
    setExporting(true);
    try {
      const response = await fetch(
        apiUrl(`/api/companies/${companyId}/vat-workpapers/${selectedWorkpaperId}/export`),
        { credentials: "include" }
      );
      if (!response.ok) throw new Error(await failedDownloadMessage(response));
      const blob = await response.blob();
      const disposition = response.headers.get("Content-Disposition") ?? "";
      const filename = disposition.match(/filename="([^"]+)"/)?.[1] ?? "vat-workpaper.xlsx";
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (error: any) {
      toast({
        variant: "destructive",
        title: translateNow("toasts.couldNotExportVatWorkpaper"),
        description: error?.message,
      });
    } finally {
      setExporting(false);
    }
  };

  const detail = detailQuery.data;
  // T-760: a view-only client link keeps the workpaper readable; the server refuses every write.
  const readOnly = isWorkpaperReadOnly(detail?.accessLevel);
  const rows = detail?.rows ?? [];
  const draftRows = rows.filter((row) => row.status === "draft");
  const approvedRows = rows.filter((row) => row.status === "approved");
  const totals = detail?.totals ?? detail?.workpaper.totalsSnapshot ?? {};
  const { outputVat, inputVat } = vatWorkpaperTiles(totals);
  const payableVat = Number(totals.box14PayableTax ?? 0);
  // T-086: the workpaper's Box 14 is its own sum; the VAT 201 engine figure is shown beside it.
  const engineBox14 = detail?.engineBox14PayableTax ?? null;
  const box14Difference = detail?.box14Difference ?? null;
  const box14Differs = box14Difference !== null && box14Difference !== 0;
  const outputAmount = Number(totals.box8TotalAmount ?? 0);
  const inputAmount = Number(totals.box11TotalAmount ?? 0);

  // An amount that cannot be read is an error, never 0: derived VAT and gross are left alone.
  const amountIsBad = (value: string) => evaluateAmountStrict(value).error;
  const badTaxable = amountIsBad(rowForm.taxableAmount);
  const badVat = amountIsBad(rowForm.vatAmount);
  const badGross = amountIsBad(rowForm.grossAmount);
  const manualAmountsInvalid = badTaxable || badVat || badGross;

  const updateRowAmount = (value: string) => {
    if (amountIsBad(value)) {
      setRowForm((form) => ({ ...form, taxableAmount: value }));
      return;
    }
    const taxableAmount = toMoney(value);
    const vatAmount = defaultVatFor(rowForm.rowCategory, taxableAmount);
    setRowForm((form) => ({
      ...form,
      taxableAmount: value,
      vatAmount: String(vatAmount || ""),
      grossAmount: String(toMoney(taxableAmount + vatAmount) || ""),
    }));
  };

  const updateRowVatAmount = (value: string) => {
    if (amountIsBad(value) || badTaxable) {
      setRowForm((form) => ({ ...form, vatAmount: value }));
      return;
    }
    const taxableAmount = toMoney(rowForm.taxableAmount);
    const vatAmount = toMoney(value);
    setRowForm((form) => ({
      ...form,
      vatAmount: value,
      grossAmount: String(toMoney(taxableAmount + vatAmount) || ""),
    }));
  };

  const updateRowCategory = (rowCategory: VatRowCategory) => {
    if (badTaxable) {
      setRowForm((form) => ({ ...form, rowCategory }));
      return;
    }
    const taxableAmount = toMoney(rowForm.taxableAmount);
    const vatAmount = defaultVatFor(rowCategory, taxableAmount);
    setRowForm((form) => ({
      ...form,
      rowCategory,
      vatAmount: String(vatAmount || ""),
      grossAmount: String(toMoney(taxableAmount + vatAmount) || ""),
    }));
  };

  return (
    <Card data-testid="vat-workpaper-panel">
      <CardHeader className="pb-4">
        <VatWorkpaperReadOnlyNote accessLevel={detail?.accessLevel} />
        <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
          <div className="space-y-1">
            <CardTitle>
              <T k="components.vwTitle" />
            </CardTitle>
            <CardDescription>
              <T k="components.vwDescription" />
            </CardDescription>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              onClick={() => pullFromBooksMutation.mutate()}
              disabled={readOnly || !selectedWorkpaperId || pullFromBooksMutation.isPending}
              data-testid="button-pull-vat-workpaper-from-books"
            >
              <BookOpen className="w-4 h-4 me-2" />
              {pullFromBooksMutation.isPending
                ? t["components.vatWorkpaperPulling"]
                : t["components.vatWorkpaperPull"]}
            </Button>
            <Button
              variant="outline"
              onClick={() => void downloadWorkbook()}
              disabled={!selectedWorkpaperId || exporting}
              data-testid="button-export-vat-workpaper"
            >
              <Download className="w-4 h-4 me-2" />
              {exporting ? t["components.vwExporting"] : t["components.vwExport"]}
            </Button>
            {canGenerateVatReturn && !readyForReturn ? (
              <Button asChild variant="outline" data-testid="link-workpaper-create-return">
                <Link href="/vat-filing">
                  <Check className="w-4 h-4 me-2" />
                  <T k="components.vwCreateFromReturns" />
                </Link>
              </Button>
            ) : canGenerateVatReturn ? (
              <Button
                {...generateGate}
                onClick={() => generateReturnMutation.mutate()}
                disabled={
                  readOnly ||
                  "disabled" in generateGate ||
                  !selectedWorkpaperId ||
                  generateReturnMutation.isPending
                }
                data-testid="button-generate-return-from-workpaper"
              >
                {generateReturnMutation.isPending ? (
                  <Loader2 className="w-4 h-4 me-2 animate-spin" />
                ) : (
                  <Check className="w-4 h-4 me-2" />
                )}
                <T k="components.vwGenerateReturn" />
              </Button>
            ) : (
              <Button asChild data-testid="link-workpaper-add-trn">
                <Link href="/company-profile">
                  <AlertTriangle className="w-4 h-4 me-2" />
                  <T k="components.vwAddTrn" />
                </Link>
              </Button>
            )}
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-5">
        <WorkpaperWarnings warnings={detail?.warnings} />
        <div className="grid gap-3 lg:grid-cols-[1fr_auto]">
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1">
              <Label htmlFor="vatWorkpaperPeriodStart">
                <T k="components.vwPeriodStart" />
              </Label>
              <DatePicker
                id="vatWorkpaperPeriodStart"
                value={periodStart}
                onChange={(value) => setPeriodStart(value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="vatWorkpaperPeriodEnd">
                <T k="components.vwPeriodEnd" />
              </Label>
              <DatePicker
                id="vatWorkpaperPeriodEnd"
                value={periodEnd}
                onChange={(value) => setPeriodEnd(value)}
              />
            </div>
            <div className="space-y-1">
              <Label>
                <T k="components.vwWorkpaper" />
              </Label>
              <Select value={selectedWorkpaperId ?? ""} onValueChange={setSelectedWorkpaperId}>
                <SelectTrigger data-testid="select-vat-workpaper">
                  <SelectValue
                    placeholder={
                      workpapers.length
                        ? t["components.vatWorkpaperSelect"]
                        : t["components.vatWorkpaperNone"]
                    }
                  />
                </SelectTrigger>
                <SelectContent>
                  {workpapers.map((workpaper) => (
                    <SelectItem key={workpaper.id} value={workpaper.id}>
                      {formatDateRange(workpaper.periodStart, workpaper.periodEnd, locale)} ·{" "}
                      {statusLabel(workpaper.status)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="flex items-end gap-2">
            <Button
              onClick={() => createMutation.mutate()}
              disabled={
                readOnly || !companyId || !periodStart || !periodEnd || createMutation.isPending
              }
              data-testid="button-create-vat-workpaper"
            >
              <Plus className="w-4 h-4 me-2" />
              {createMutation.isPending ? t["components.vwOpening"] : t["components.vwCreateOpen"]}
            </Button>
            <Button
              variant="outline"
              onClick={() =>
                queryClient.invalidateQueries({
                  queryKey: ["/api/companies", companyId, "vat-workpapers", selectedWorkpaperId],
                })
              }
              disabled={!selectedWorkpaperId}
              title={t["components.vatWorkpaperRefresh"]}
            >
              <RefreshCw className="w-4 h-4" />
            </Button>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
          <div className="rounded-md border bg-muted/20 p-3">
            <p className="text-xs text-muted-foreground">
              <T k="components.vwApprovedRows" />
            </p>
            <p className="text-lg font-semibold">{approvedRows.length}</p>
          </div>
          <div className="rounded-md border bg-muted/20 p-3">
            <p className="text-xs text-muted-foreground">
              <T k="components.vwDraftRows" />
            </p>
            <div className="flex items-center justify-between gap-2">
              <p className="text-lg font-semibold">{draftRows.length}</p>
              {draftRows.length > 0 && (
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 px-2 text-xs"
                  onClick={() => approveAllMutation.mutate()}
                  disabled={readOnly || approveAllMutation.isPending}
                  data-testid="button-approve-vat-workpaper-drafts"
                >
                  <T k="components.vwApprove" />
                </Button>
              )}
            </div>
          </div>
          <div className="rounded-md border bg-muted/20 p-3">
            <p className="text-xs text-muted-foreground">
              <T k="components.vwOutputAmount" />
            </p>
            <p className="text-lg font-semibold" data-testid="vat-workpaper-total-sales">
              <Money amount={outputAmount} />
            </p>
          </div>
          <div className="rounded-md border bg-muted/20 p-3">
            <p className="text-xs text-muted-foreground">
              <T k="components.vwInputAmount" />
            </p>
            <p className="text-lg font-semibold">
              <Money amount={inputAmount} />
            </p>
          </div>
          <div className="rounded-md border bg-muted/20 p-3">
            <p className="text-xs text-muted-foreground">
              <T k="components.vwNetVat" />
            </p>
            <p
              className={`text-lg font-semibold ${payableVat >= 0 ? "text-foreground" : "text-positive"}`}
              data-testid="vat-workpaper-net-vat"
            >
              <Money amount={Math.abs(payableVat)} />
            </p>
            <p className="text-xs text-muted-foreground">
              <T k="components.vwOutputShort" /> <Money amount={outputVat} /> ·{" "}
              <T k="components.vwInputShort" /> <Money amount={inputVat} />
            </p>
            <p className="text-xs text-muted-foreground" data-testid="vat-workpaper-box14-compare">
              <T k="components.vwWorkpaperBox14" />: <Money amount={payableVat} /> ·{" "}
              <T k="components.vwEngineBox14" />:{" "}
              {engineBox14 === null ? "-" : <Money amount={engineBox14} />}
              {detail?.engineCompanyOnly && (
                <>
                  {" "}
                  (<T k="components.vwEngineCompanyOnly" />)
                </>
              )}
            </p>
            {box14Differs && (
              <p className="text-xs text-destructive" data-testid="vat-workpaper-box14-diff">
                <T k="components.vwBox14Differs" />{" "}
                <Money amount={Math.abs(box14Difference ?? 0)} />
              </p>
            )}
          </div>
        </div>

        <div className="rounded-md border">
          <div className="border-b bg-muted/30 px-3 py-2">
            <p className="font-medium">
              <T k="components.vwEntryGrid" />
            </p>
            <p className="text-xs text-muted-foreground">
              <T k="components.vwGridHint" />
            </p>
          </div>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="min-w-36">
                    <T k="components.vwColDate" />
                  </TableHead>
                  <TableHead className="min-w-56">
                    <T k="components.vwColParty" />
                  </TableHead>
                  <TableHead className="min-w-36">
                    <T k="components.vwColNumber" />
                  </TableHead>
                  <TableHead className="min-w-44">
                    <T k="components.vwColCategory" />
                  </TableHead>
                  <TableHead className="min-w-32">
                    <T k="components.vwColEmirate" />
                  </TableHead>
                  <TableHead data-numeric className="min-w-32">
                    <T k="components.vwColAmount" />
                  </TableHead>
                  <TableHead data-numeric className="min-w-32">
                    <T k="components.vwColVat" />
                  </TableHead>
                  <TableHead data-numeric className="min-w-32">
                    <T k="components.vwColGross" />
                  </TableHead>
                  <TableHead className="min-w-28">
                    <T k="components.vwColStatus" />
                  </TableHead>
                  <TableHead data-numeric className="w-12">
                    <T k="components.vwColAction" />
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                <TableRow className="bg-background">
                  <TableCell>
                    <DatePicker
                      className="h-8 min-w-32"
                      value={rowForm.documentDate}
                      onChange={(value) => setRowForm((form) => ({ ...form, documentDate: value }))}
                      data-testid="input-vat-row-document-date"
                    />
                  </TableCell>
                  <TableCell>
                    <Input
                      className="h-8 min-w-52"
                      placeholder={t["components.vatWorkpaperCounterparty"]}
                      value={rowForm.counterpartyName}
                      onChange={(event) =>
                        setRowForm((form) => ({ ...form, counterpartyName: event.target.value }))
                      }
                      data-testid="input-vat-row-counterparty"
                    />
                  </TableCell>
                  <TableCell>
                    <Input
                      className="h-8 min-w-32"
                      placeholder="INV-1001"
                      value={rowForm.invoiceNumber}
                      onChange={(event) =>
                        setRowForm((form) => ({ ...form, invoiceNumber: event.target.value }))
                      }
                      data-testid="input-vat-row-invoice-number"
                    />
                  </TableCell>
                  <TableCell>
                    <Select
                      value={rowForm.rowCategory}
                      onValueChange={(value) => updateRowCategory(value as VatRowCategory)}
                    >
                      <SelectTrigger className="h-8 min-w-40" data-testid="select-vat-row-category">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {vatRowCategories.map((category) => (
                          <SelectItem key={category.value} value={category.value}>
                            {categoryLabel(category.value)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </TableCell>
                  <TableCell>
                    <Select
                      value={rowForm.emirate}
                      onValueChange={(value) => setRowForm((form) => ({ ...form, emirate: value }))}
                    >
                      <SelectTrigger className="h-8 min-w-32">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {vatEmirates.map((emirate) => (
                          <SelectItem key={emirate.value} value={emirate.value}>
                            {emirateLabel(emirate.value)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </TableCell>
                  <TableCell>
                    <Input
                      className={`h-8 min-w-28 text-end ${badTaxable ? "border-destructive" : ""}`}
                      aria-invalid={badTaxable}
                      inputMode="decimal"
                      placeholder="0.00"
                      value={rowForm.taxableAmount}
                      onChange={(event) => updateRowAmount(event.target.value)}
                      data-testid="input-vat-row-taxable-amount"
                    />
                  </TableCell>
                  <TableCell>
                    <Input
                      className={`h-8 min-w-28 text-end ${badVat ? "border-destructive" : ""}`}
                      aria-invalid={badVat}
                      inputMode="decimal"
                      placeholder="0.00"
                      value={rowForm.vatAmount}
                      onChange={(event) => updateRowVatAmount(event.target.value)}
                      data-testid="input-vat-row-vat-amount"
                    />
                  </TableCell>
                  <TableCell>
                    <Input
                      className={`h-8 min-w-28 text-end ${badGross ? "border-destructive" : ""}`}
                      aria-invalid={badGross}
                      inputMode="decimal"
                      placeholder="0.00"
                      value={rowForm.grossAmount}
                      onChange={(event) =>
                        setRowForm((form) => ({ ...form, grossAmount: event.target.value }))
                      }
                    />
                  </TableCell>
                  <TableCell>
                    <Badge variant="default">{statusLabel("approved")}</Badge>
                  </TableCell>
                  <TableCell data-numeric>
                    <Button
                      size="sm"
                      onClick={() => addRowMutation.mutate()}
                      disabled={
                        readOnly ||
                        !selectedWorkpaperId ||
                        manualAmountsInvalid ||
                        addRowMutation.isPending
                      }
                      data-testid="button-add-vat-workpaper-row"
                    >
                      <T k="components.vwAdd" />
                    </Button>
                    {manualAmountsInvalid && (
                      <p
                        role="alert"
                        className="mt-1 text-xs text-destructive"
                        data-testid="vat-row-amount-error"
                      >
                        {translateNow("components.vwAmountInvalid")}
                      </p>
                    )}
                  </TableCell>
                </TableRow>
                {detailQuery.isLoading ? (
                  <TableRow>
                    <TableCell
                      colSpan={10}
                      className="py-8 text-center text-sm text-muted-foreground"
                    >
                      <T k="components.vwLoading" />
                    </TableCell>
                  </TableRow>
                ) : rows.length === 0 ? (
                  <TableRow>
                    <TableCell
                      colSpan={10}
                      className="py-8 text-center text-sm text-muted-foreground"
                    >
                      <T k="components.vatWorkpaperEmpty" />
                    </TableCell>
                  </TableRow>
                ) : (
                  rows.map((row) => (
                    <TableRow key={row.id}>
                      <TableCell>{formatDisplayDate(row.documentDate, locale) || "-"}</TableCell>
                      <TableCell>
                        <p className="max-w-56 truncate">{row.counterpartyName || "-"}</p>
                        {row.counterpartyTrn && (
                          <p className="text-xs text-muted-foreground">{row.counterpartyTrn}</p>
                        )}
                      </TableCell>
                      <TableCell>
                        <p className="font-medium">{row.invoiceNumber || "-"}</p>
                        <p className="text-xs text-muted-foreground">{row.vat201Box}</p>
                      </TableCell>
                      <TableCell>{categoryLabel(row.rowCategory)}</TableCell>
                      <TableCell>{row.emirate ? emirateLabel(row.emirate) : "-"}</TableCell>
                      <TableCell data-numeric>
                        <Money amount={Number(row.taxableAmount ?? 0)} />
                      </TableCell>
                      <TableCell data-numeric>
                        <Money amount={Number(row.vatAmount ?? 0)} />
                      </TableCell>
                      <TableCell data-numeric>
                        <Money amount={Number(row.grossAmount ?? 0)} />
                      </TableCell>
                      <TableCell>
                        <Badge
                          variant={
                            row.status === "approved"
                              ? "default"
                              : row.status === "excluded"
                                ? "outline"
                                : "secondary"
                          }
                        >
                          {statusLabel(row.status)}
                        </Badge>
                      </TableCell>
                      <TableCell data-numeric>
                        <div className="flex items-center justify-end gap-1.5">
                          {row.journalEntryId ? (
                            <Badge variant="outline">
                              <T k="components.vwPosted" />
                            </Badge>
                          ) : canPostVatWorkpaperRow(row) ? (
                            <Button
                              variant="outline"
                              size="sm"
                              className="h-8 px-2"
                              disabled={readOnly || postRowMutation.isPending}
                              onClick={() => postRowMutation.mutate(row.id)}
                              data-testid={`button-post-vat-workpaper-row-${row.id}`}
                            >
                              <T k="components.vwPost" />
                            </Button>
                          ) : null}
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8 text-destructive hover:bg-destructive/10 hover:text-destructive"
                            disabled={readOnly || deleteRowMutation.isPending}
                            aria-label={formatMessage(t["components.vwRemoveRowLabel"], {
                              number: row.invoiceNumber || "",
                            }).trim()}
                            title={t["components.vatWorkpaperRemoveRow"]}
                            onClick={async () => {
                              if (await confirm({ description: t["components.vwRemoveConfirm"] })) {
                                deleteRowMutation.mutate(row.id);
                              }
                            }}
                            data-testid={`button-delete-vat-workpaper-row-${row.id}`}
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
        </div>

        <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_18rem]">
          <div className="space-y-2">
            <Label htmlFor="vatWorkpaperPaste">
              <T k="components.vwPasteFromExcel" />
            </Label>
            <Textarea
              id="vatWorkpaperPaste"
              value={pastedRows}
              onChange={(event) => setPastedRows(event.target.value)}
              className="min-h-28 tabular-nums text-xs"
              placeholder={t["components.vwPastePlaceholder"]}
              data-testid="textarea-vat-workpaper-paste"
            />
          </div>
          <div className="space-y-3 rounded-md border bg-muted/20 p-3">
            <div>
              <p className="text-xs text-muted-foreground">
                <T k="components.vwDefaultPastedCategory" />
              </p>
              <p className="text-sm font-medium">{categoryLabel(rowForm.rowCategory)}</p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">
                <T k="components.vwPreviewRows" />
              </p>
              <p className="text-lg font-semibold">{pastePreviewRows.length}</p>
            </div>
            {pasteBadAmountRows.length > 0 && (
              <p role="alert" className="text-xs text-destructive">
                {formatMessage(translateNow("components.vwPasteBadAmounts"), {
                  rows: pasteBadAmountRows.join(", "),
                })}
              </p>
            )}
            {pasteUnknownCategoryRows.length > 0 && (
              <p role="alert" className="text-xs text-destructive">
                {formatMessage(translateNow("components.vwPasteUnknownCategory"), {
                  rows: pasteUnknownCategoryRows.join(", "),
                })}
              </p>
            )}
            <Button
              className="w-full"
              onClick={() => importRowsMutation.mutate()}
              disabled={
                readOnly ||
                !selectedWorkpaperId ||
                pastePreviewRows.length === 0 ||
                pasteBlocked ||
                importRowsMutation.isPending
              }
              data-testid="button-import-vat-workpaper-paste"
            >
              <T k="components.vwImportPastedRows" />
            </Button>
          </div>
        </div>
      </CardContent>
      {confirmDialog}
    </Card>
  );
}
