import { MAX_UPLOAD_BYTES } from "@shared/upload-limits";
// ClientPortfolio module (W5-D split of ClientPortfolio.tsx; no behaviour change).
import { FileDrop } from "@/components/ui/file-drop";
import { DatePicker } from "@/components/ui/date-picker";
import { T } from "@/components/layout/T";
import { VatWorkpaperReadOnlyNote } from "@/components/vat/VatWorkpaperReadOnlyNote";
import { WorkpaperWarnings } from "@/components/vat/WorkpaperWarnings";
import { isWorkpaperReadOnly, workpaperLinkCan } from "@/lib/vat-workpaper-access";
import { useFirmPermissions } from "@/hooks/useFirmPermissions";
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import {
  Plus,
  BookOpen,
  Upload,
  Calculator,
  CheckCircle2,
  FileText,
  RefreshCw,
  Copy,
  ScanLine,
  Check,
  XCircle,
  Trash2,
  Download,
  ArrowLeft,
  PenLine,
  Sparkles,
} from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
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
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useToast } from "@/hooks/use-toast";
import { apiUrl } from "@/lib/api";
import { ApiError, apiRequest, queryClient } from "@/lib/queryClient";
import {
  evaluateAmountExpression,
  evaluateAmountStrict,
  parseVatPasteRows,
  vatIssueRows,
  vatRowHasBlockingIssue,
  vatRowImportPayload,
  vat201CopyGroups,
  vatEmirates,
  vatRowCategories,
  vatRowCategoryLabel,
  type VatRowCategory,
} from "@/lib/vat-workpaper-grid";
import { uaeMonthBounds } from "@/lib/uae-month";
import { POSTABLE_VAT_CATEGORIES } from "./types";
import { useFirmText } from "./text";
import { resolveSelectedId } from "@/lib/selection";
import type {
  BookkeeperClient,
  BookkeeperDashboard,
  ClientWithStats,
  VatWorkpaperAttachment,
  VatWorkpaperDetail,
  VatWorkpaperRow,
  VatWorkpaperSummary,
} from "./types";
import {
  copyText,
  formatAed,
  formatDays,
  formatPeriod,
  hasClientService,
  inputDate,
  readEvidenceText,
  readFileAsBase64,
  todayInput,
} from "./helpers";
import { translateNow, formatMessage } from "@/lib/i18n";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { LeaveWithoutSavingDialog } from "@/components/invoices/LeaveWithoutSavingDialog";
import { useUnsavedChangesGuard } from "@/hooks/useUnsavedChangesGuard";
import { useConfirm } from "@/components/ConfirmDialog";
import { vatWorkpaperTiles } from "@/lib/vat-workpaper-tiles";
import { failedDownloadMessage } from "@/lib/validation-messages";

const VX_AR: Record<string, string> = {
  "VAT workpaper ready": "ورقة عمل الضريبة جاهزة",
  row: "صف",
  rows: "صفوف",
  parsed: "تم تحليلها",
  "VAT Submission Workspace": "مساحة تقديم ضريبة القيمة المضافة",
  "Bookkeeper VAT workbook for invoice entry, scanned evidence, draft OCR review, VAT 201 totals, and copy-paste FTA filing figures. No FTA submission happens here.":
    "مصنف ضريبة القيمة المضافة لمسك الدفاتر: إدخال الفواتير والأدلة الممسوحة ومراجعة مسودات القراءة الضوئية وإجماليات إقرار 201 وأرقام التقديم الجاهزة للنسخ إلى الهيئة. لا يتم أي تقديم إلى الهيئة من هنا.",
  "Create/Open": "إنشاء/فتح",
  "Pull from books": "السحب من الدفاتر",
  "Pulling…": "جارٍ السحب…",
  "Exporting…": "جارٍ التصدير…",
  "Select workpaper": "اختر ورقة العمل",
  "Draft / excluded": "مسودة / مستبعد",
  "Output / input VAT": "ضريبة المخرجات / المدخلات",
  "VAT 201 Review": "مراجعة إقرار 201",
  "Edit rows, approve drafts, exclude mistakes, then review totals in VAT 201 Review.":
    "عدّل الصفوف واعتمد المسودات واستبعد الأخطاء ثم راجع الإجماليات في مراجعة إقرار 201.",
  Date: "التاريخ",
  "Customer / vendor": "العميل / المورد",
  TRN: "الرقم الضريبي",
  VAT: "ضريبة القيمة المضافة",
  editing: "قيد التعديل",
  "new row": "صف جديد",
  Save: "حفظ",
  Add: "إضافة",
  Edit: "تعديل",
  Post: "ترحيل",
  "Tip: you can type a sum like 7800+1850": "تلميح: يمكنك كتابة مجموع مثل 7800+1850",
  "Posted to the general ledger": "رُحّل إلى دفتر الأستاذ",
  "Post this sale to the ledger so it shows in the journal, P&L and balance sheet":
    "رحّل هذا البيع إلى دفتر الأستاذ ليظهر في القيود وقائمة الدخل والميزانية",
  "Approve draft VAT row": "اعتماد صف الضريبة المسودة",
  "Exclude draft VAT row": "استبعاد صف الضريبة المسودة",
  "Delete this row": "حذف هذا الصف",
  "Delete this draft row": "حذف هذا الصف المسودة",
  "Delete this VAT row? This removes it and any attached evidence and updates the totals.":
    "حذف صف الضريبة هذا؟ سيُزال مع أي أدلة مرفقة وتُحدَّث الإجماليات.",
  "Delete this draft row? This removes it and any attached evidence.":
    "حذف هذا الصف المسودة؟ سيُزال مع أي أدلة مرفقة.",
  "No VAT rows yet. Add invoice lines manually, paste rows from Excel, or upload evidence as OCR drafts.":
    "لا توجد صفوف ضريبة بعد. أضف بنود الفواتير يدويًا أو الصق صفوفًا من Excel أو ارفع الأدلة كمسودات قراءة ضوئية.",
  "Manual adjustments must explain the audit reason before they can be saved.":
    "يجب أن تشرح التسويات اليدوية سبب التدقيق قبل حفظها.",
  "VAT 201 box, e.g. box9ExpensesVat": "خانة إقرار 201، مثل box9ExpensesVat",
  "Adjustment amount": "مبلغ التسوية",
  "Notes / OCR text": "ملاحظات / نص القراءة الضوئية",
  "Audit reason for overrides or manual adjustments": "سبب التدقيق للتجاوزات أو التسويات اليدوية",
  "Headers are supported: category, invoice number, date, customer/vendor, TRN, emirate, taxable amount, VAT amount, gross amount, notes.":
    "العناوين المدعومة: الفئة، رقم الفاتورة، التاريخ، العميل/المورد، الرقم الضريبي، الإمارة، المبلغ الخاضع، مبلغ الضريبة، الإجمالي، الملاحظات.",
  "Import .xlsx": "استيراد .xlsx",
  "Importing…": "جارٍ الاستيراد…",
  "Uploaded files create draft OCR rows. They do not count until approved.":
    "تنشئ الملفات المرفوعة صفوف مسودة بالقراءة الضوئية. ولا تُحتسب حتى تُعتمد.",
  "Approve only after the bookkeeper has checked the scanned values against evidence.":
    "اعتمد فقط بعد أن يطابق المحاسب القيم الممسوحة مع الأدلة.",
  "Approved rows are aggregated below. Copy each value into the FTA portal manually; this does not submit to FTA.":
    "تُجمّع الصفوف المعتمدة أدناه. انسخ كل قيمة إلى بوابة الهيئة يدويًا؛ هذا لا يقدّم أي شيء إلى الهيئة.",
  "Uploaded invoices and receipts stay linked to VAT rows for refund support and later review.":
    "تبقى الفواتير والإيصالات المرفوعة مرتبطة بصفوف الضريبة لدعم الاسترداد والمراجعة لاحقًا.",
  "Create a VAT workpaper to start entering VAT rows and reviewing OCR drafts.":
    "أنشئ ورقة عمل ضريبة لبدء إدخال صفوف الضريبة ومراجعة مسودات القراءة الضوئية.",
  Delete: "حذف",
  "Could not create VAT workpaper": "تعذّر إنشاء ورقة عمل الضريبة",
  "Could not add VAT row": "تعذّرت إضافة صف الضريبة",
  "Could not update VAT row": "تعذّر تحديث صف الضريبة",
  "Could not log OCR draft": "تعذّر تسجيل مسودة القراءة الضوئية",
  "Could not delete VAT row": "تعذّر حذف صف الضريبة",
  "Posted to ledger": "تم الترحيل إلى الدفتر",
  "This entry now shows in the journal, P&L and balance sheet.":
    "يظهر هذا القيد الآن في القيود وقائمة الدخل والميزانية.",
  "Could not post to ledger": "تعذّر الترحيل إلى الدفتر",
  "Could not recalculate VAT workpaper": "تعذّرت إعادة حساب ورقة عمل الضريبة",
  "No FTA submission was performed.": "لم يتم أي تقديم إلى الهيئة.",
  "Could not generate VAT return": "تعذّر إنشاء إقرار الضريبة",
  "Evidence file is not downloadable": "ملف الدليل غير قابل للتنزيل",
  "This evidence record was logged before file storage was enabled.":
    "سُجّل هذا الدليل قبل تفعيل تخزين الملفات.",
  "Could not download evidence": "تعذّر تنزيل الدليل",
  file: "ملف",
  ocr: "قراءة ضوئية",
  manual: "يدوي",
  import: "استيراد",
  generated: "مُولَّد",
  "FTA VAT 201 copy fields": "حقول نسخ إقرار ضريبة القيمة المضافة 201 للهيئة",
  "No draft rows to approve": "لا توجد صفوف مسودة للاعتماد",
  "Bulk approve failed": "فشل الاعتماد الجماعي",
  "Totals recalculated — approved rows now flow into the VAT 201.":
    "أُعيد حساب الإجماليات — الصفوف المعتمدة تنتقل الآن إلى إقرار 201.",
  "Books already up to date": "الدفاتر محدّثة بالفعل",
  "Issued invoices and posted receipts for the period are in as drafts — review and approve.":
    "أُضيفت الفواتير الصادرة والإيصالات المرحّلة للفترة كمسودات — راجعها واعتمدها.",
  "Every document in this period is already on the workpaper.":
    "كل مستند في هذه الفترة موجود بالفعل في ورقة العمل.",
  "Could not pull from books": "تعذّر السحب من الدفاتر",
  "Could not download template": "تعذّر تنزيل القالب",
  "Workpaper exported": "تم تصدير ورقة العمل",
  "Excel copy saved — grid plus copy-ready VAT 201 sheet.":
    "حُفظت نسخة Excel — الشبكة مع ورقة إقرار 201 الجاهزة للنسخ.",
  "Could not export workpaper": "تعذّر تصدير ورقة العمل",
  "Could not read the file": "تعذّرت قراءة الملف",
  "No invoice": "بلا فاتورة",
  "The row may already be saved: check the list before you try again.":
    "ربما حُفظ الصف بالفعل: تحقق من القائمة قبل المحاولة مرة أخرى.",
};

export function VatWorkspacePanel({
  dashboard,
  clients,
  onOpenWorkspace,
}: {
  dashboard?: BookkeeperDashboard;
  clients: ClientWithStats[];
  onOpenWorkspace: (companyId: string) => void;
}) {
  const { b, fx, status } = useFirmText();
  const { data } = useQuery<{ workpapers: VatWorkpaperSummary[] }>({
    queryKey: ["/api/firm/vat-workpapers"],
  });
  const workpapers = data?.workpapers ?? [];
  const draftCount = workpapers.filter(
    (workpaper) => workpaper.status === "draft" || workpaper.status === "in_review"
  ).length;
  const dueClients = (dashboard?.clients ?? [])
    .filter((client) => hasClientService(client, "vat") && client.vat.status !== "filed")
    .sort((a, b) => (a.vat.daysTilDue ?? 99999) - (b.vat.daysTilDue ?? 99999))
    .slice(0, 6);
  const recentWorkpapers = workpapers.slice(0, 5);

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <CardTitle className="text-base flex items-center gap-2">
              <Calculator className="w-4 h-4 text-primary" />
              <T k="pages.vatSubmissionWorkspace" />
            </CardTitle>
            <p className="text-sm text-muted-foreground mt-1">
              {b(
                "VAT-only workpapers for invoice rows, OCR drafts, evidence, and copy-ready VAT 201 figures.",
                "أوراق عمل خاصة بضريبة القيمة المضافة لصفوف الفواتير ومسودات القراءة الضوئية والأدلة وأرقام إقرار 201 الجاهزة للنسخ."
              )}
            </p>
          </div>
          <Badge variant="outline">
            {draftCount} {b("draft/review workpapers", "أوراق عمل مسودة/قيد المراجعة")}
          </Badge>
        </div>
      </CardHeader>
      <CardContent className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <p className="text-sm font-medium">
              <T k="pages.vatQueue2" />
            </p>
            <span className="text-xs text-muted-foreground">
              {dashboard?.summary.vatDue28Days ?? 0} {b("due in 28d", "مستحقة خلال 28 يومًا")}
            </span>
          </div>
          {dueClients.length === 0 ? (
            <div className="rounded-md border border-dashed p-4 text-sm text-muted-foreground">
              <T k="pages.noVatQueueItemsNeedAction" />
            </div>
          ) : (
            dueClients.map((client) => (
              <div
                key={client.companyId}
                className="rounded-md border p-3 flex items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <p className="font-medium truncate">{client.companyName}</p>
                  <p className="text-xs text-muted-foreground">
                    {fx(client.vat.cohortLabel)} ·{" "}
                    {fx(formatPeriod(client.vat.periodStart, client.vat.periodEnd))} ·{" "}
                    {fx(formatDays(client.vat.daysTilDue))}
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => onOpenWorkspace(client.companyId)}
                >
                  <T k="pages.workspace" />
                </Button>
              </div>
            ))
          )}
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <p className="text-sm font-medium">
              <T k="pages.recentWorkpapers" />
            </p>
            <span className="text-xs text-muted-foreground">
              {workpapers.length} {b("total", "الإجمالي")}
            </span>
          </div>
          {recentWorkpapers.length === 0 ? (
            <div className="rounded-md border border-dashed p-4 text-sm text-muted-foreground">
              {b(
                "No VAT workpapers yet. Open a client from the VAT queue to create one.",
                "لا توجد أوراق عمل ضريبة قيمة مضافة بعد. افتح عميلًا من قائمة الضريبة لإنشاء واحدة."
              )}
            </div>
          ) : (
            recentWorkpapers.map((workpaper) => (
              <div
                key={workpaper.id}
                className="rounded-md border p-3 flex items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <p className="font-medium truncate">{workpaper.companyName}</p>
                  <p className="text-xs text-muted-foreground">
                    {fx(formatPeriod(workpaper.periodStart, workpaper.periodEnd))} ·{" "}
                    {status(workpaper.status)}
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => onOpenWorkspace(workpaper.companyId)}
                >
                  {b("Open", "فتح")}
                </Button>
              </div>
            ))
          )}
          {clients.length > 0 && dueClients.length === 0 && (
            <Button size="sm" variant="outline" onClick={() => onOpenWorkspace(clients[0].id)}>
              <T k="pages.createForFirstClient" />
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

const SOURCE_ICONS = {
  manual: PenLine,
  ocr: ScanLine,
  import: Upload,
  generated: Sparkles,
} as const;

/** One distinct shape per source; the same text is its accessible name and its tooltip. */
function SourceIcon({ method, label }: { method: VatWorkpaperRow["sourceMethod"]; label: string }) {
  const Icon = SOURCE_ICONS[method] ?? FileText;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          role="img"
          aria-label={label}
          tabIndex={0}
          data-testid={`vat-row-source-${method}`}
          className="inline-flex h-7 w-7 items-center justify-center rounded-md border text-muted-foreground"
        >
          <Icon className="h-4 w-4" aria-hidden />
        </span>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

/**
 * The VAT workpaper body, rendered by the /firm/clients/:companyId/vat-workpaper page. The picked
 * workpaper lives in the page's query string (`?workpaper=`), so a refresh keeps it.
 */
/** True when a write failed without a clear answer on whether the server saved it. */
function isUnknownResult(e: unknown): boolean {
  if (e instanceof TypeError) return true;
  if (e instanceof ApiError) return e.status >= 500;
  return typeof e === "object" && e !== null && (e as { name?: unknown }).name === "AbortError";
}

/** The row form with every typed value cleared (category, box and emirate are kept). */
function blankRowForm<T extends { status: string; sourceMethod: string }>(form: T): T {
  return {
    ...form,
    status: "approved",
    sourceMethod: "manual",
    invoiceNumber: "",
    documentDate: todayInput(),
    counterpartyName: "",
    counterpartyTrn: "",
    taxableAmount: "",
    vatAmount: "",
    adjustmentAmount: "",
    grossAmount: "",
    notes: "",
    auditReason: "",
  } as T;
}

/** Statuses the server accepts for generating a return (normalizeWorkpaperStatus). */
const FIRM_READY_FOR_RETURN = new Set(["prepared", "reviewed", "in_review", "ready", "generated"]);

export function VatWorkspaceView({
  client,
  ops,
  pickedWorkpaperId,
  onPickWorkpaper,
  onBack,
}: {
  client: ClientWithStats;
  ops: BookkeeperClient | undefined;
  pickedWorkpaperId: string | null;
  /** `null` drops the picked id from the URL (it was stale and nothing is open). */
  onPickWorkpaper: (id: string | null) => void;
  onBack: () => void;
}) {
  const { isAr, vat, fx, fdShort, status: statusWord } = useFirmText();
  const vx = (text: string) => (isAr ? (VX_AR[text] ?? text) : text);
  const { confirm, confirmDialog } = useConfirm();
  const { toast } = useToast();
  const [periodStart, setPeriodStart] = useState("");
  const [periodEnd, setPeriodEnd] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [evidenceFile, setEvidenceFile] = useState<File | null>(null);
  const [evidenceInputKey, setEvidenceInputKey] = useState(0);
  const [workspaceTab, setWorkspaceTab] = useState("grid");
  const [editingRowId, setEditingRowId] = useState<string | null>(null);
  // The new row's emirate: the user's choice, else the client's. Kept apart from the edited
  // row's own emirate (in rowForm) so Edit/Save/Clear never changes what a new row will use.
  const [chosenNewRowEmirate, setChosenNewRowEmirate] = useState<string | null>(null);
  const [rowForm, setRowForm] = useState({
    rowCategory: "standard_sale" as VatRowCategory,
    vat201Box: "box1bDubaiAmount",
    invoiceNumber: "",
    documentDate: todayInput(),
    counterpartyName: "",
    counterpartyTrn: "",
    emirate: client.emirate ?? "dubai",
    taxableAmount: "",
    vatAmount: "",
    adjustmentAmount: "",
    grossAmount: "",
    notes: "",
    auditReason: "",
    status: "approved" as VatWorkpaperRow["status"],
    sourceMethod: "manual" as VatWorkpaperRow["sourceMethod"],
  });
  const [pastedVatRows, setPastedVatRows] = useState("");

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- hydrates local form state from fetched data
    setPeriodStart(inputDate(ops?.vat.periodStart) || uaeMonthBounds().start);
    setPeriodEnd(inputDate(ops?.vat.periodEnd) || uaeMonthBounds().end);
    setDueDate(inputDate(ops?.vat.dueDate));
  }, [client.id, ops?.vat.dueDate, ops?.vat.periodEnd, ops?.vat.periodStart]);

  const clientEmirate = client.emirate ?? "dubai";
  const newRowEmirate = chosenNewRowEmirate ?? clientEmirate;
  const formEmirate = editingRowId ? rowForm.emirate : newRowEmirate;

  const workpapersQuery = useQuery<{ workpapers: VatWorkpaperSummary[] }>({
    queryKey: ["/api/firm/vat-workpapers", client.id],
    queryFn: () => apiRequest("GET", `/api/firm/vat-workpapers?companyId=${client.id}`),
    enabled: !!client,
  });
  const workpapers = useMemo(
    () => workpapersQuery.data?.workpapers ?? [],
    [workpapersQuery.data?.workpapers]
  );
  // A workpaper id from the URL counts only once THIS client's list has loaded and holds it (a
  // pasted id of another client's workpaper is never fetched or shown). An id this page just
  // created is trusted until the list refetch lands. Otherwise fall back to the first workpaper.
  const setSelectedWorkpaperId = onPickWorkpaper;
  const [createdWorkpaperId, setCreatedWorkpaperId] = useState<string | null>(null);
  // Data, not isSuccess: a failed background refresh must not hide the open workpaper.
  const listLoaded = workpapersQuery.data !== undefined;
  const justCreated = !!createdWorkpaperId && pickedWorkpaperId === createdWorkpaperId;
  const selectedWorkpaperId = justCreated
    ? createdWorkpaperId
    : listLoaded && workpapers.length > 0
      ? resolveSelectedId(pickedWorkpaperId, workpapers)
      : null;
  const pickedIsStale =
    listLoaded &&
    !justCreated &&
    !!pickedWorkpaperId &&
    !workpapers.some((workpaper) => workpaper.id === pickedWorkpaperId);
  useEffect(() => {
    if (pickedIsStale) onPickWorkpaper(selectedWorkpaperId);
  }, [pickedIsStale, selectedWorkpaperId, onPickWorkpaper]);

  // The form belongs to one client and one workpaper. When either really changes (not on a
  // background reload, nor when the first workpaper merely loads) the typed row, the row being
  // edited and the pasted rows are dropped, and a save that finishes later is ignored.
  const [scope, setScope] = useState({ clientId: client.id, workpaperId: null as string | null });
  const [scopeVersion, setScopeVersion] = useState(0);
  const scopeVersionRef = useRef(0);
  useEffect(() => {
    scopeVersionRef.current = scopeVersion;
  }, [scopeVersion]);
  const clientIdRef = useRef(client.id);
  useEffect(() => {
    clientIdRef.current = client.id;
  }, [client.id]);
  const clearUnsavedWork = () => {
    setEditingRowId(null);
    setRowForm((form) => blankRowForm(form));
    setPastedVatRows("");
    setEvidenceFile(null);
    setEvidenceInputKey((key) => key + 1);
  };
  const clientChanged = scope.clientId !== client.id;
  const workpaperChanged =
    !clientChanged &&
    selectedWorkpaperId !== null &&
    scope.workpaperId !== null &&
    scope.workpaperId !== selectedWorkpaperId;
  if (clientChanged || workpaperChanged) {
    setScope({ clientId: client.id, workpaperId: clientChanged ? null : selectedWorkpaperId });
    setScopeVersion((v) => v + 1);
    clearUnsavedWork();
    if (clientChanged) setChosenNewRowEmirate(null);
  } else if (selectedWorkpaperId !== null && scope.workpaperId === null) {
    setScope({ clientId: client.id, workpaperId: selectedWorkpaperId });
  }

  const detailQuery = useQuery<VatWorkpaperDetail>({
    queryKey: ["/api/firm/vat-workpapers/detail", selectedWorkpaperId],
    queryFn: () => apiRequest("GET", `/api/firm/vat-workpapers/${selectedWorkpaperId}`),
    enabled: !!selectedWorkpaperId,
  });

  type SavedScope = { scope: number; workpaperId: string | null; clientId: string };
  const captureScope = (): SavedScope => ({
    scope: scopeVersionRef.current,
    workpaperId: selectedWorkpaperId,
    clientId: client.id,
  });
  // A request that finishes after the workpaper or client changed must not touch the new form.
  const sameScope = (saved: SavedScope | undefined) =>
    saved !== undefined && saved.scope === scopeVersionRef.current;

  const refreshSavedWorkpaper = (saved: SavedScope | undefined) => {
    queryClient.invalidateQueries({ queryKey: ["/api/firm/vat-workpapers"] });
    if (!saved) return;
    queryClient.invalidateQueries({ queryKey: ["/api/firm/vat-workpapers", saved.clientId] });
    if (saved.workpaperId !== null) {
      queryClient.invalidateQueries({
        queryKey: ["/api/firm/vat-workpapers/detail", saved.workpaperId],
      });
    }
  };

  const unknownResultDescription = (e: unknown): string | undefined => {
    const raw = (e as { message?: unknown } | null | undefined)?.message;
    if (!isUnknownResult(e)) return raw as string | undefined;
    const message = typeof raw === "string" ? raw.trim() : "";
    const hint = vx("The row may already be saved: check the list before you try again.");
    return message ? `${message} ${hint}` : hint;
  };

  const createMutation = useMutation({
    networkMode: "always",
    mutationFn: () =>
      apiRequest("POST", "/api/firm/vat-workpapers", {
        companyId: client.id,
        periodStart,
        periodEnd,
        dueDate: dueDate || null,
      }),
    onMutate: captureScope,
    onSuccess: (workpaper: VatWorkpaperSummary, _vars, saved) => {
      const clientId = saved?.clientId ?? clientIdRef.current;
      if (sameScope(saved) && clientId === clientIdRef.current) {
        setCreatedWorkpaperId(workpaper.id);
        setSelectedWorkpaperId(workpaper.id);
      }
      queryClient.invalidateQueries({ queryKey: ["/api/firm/vat-workpapers"] });
      queryClient.invalidateQueries({ queryKey: ["/api/firm/vat-workpapers", clientId] });
      toast({ title: vx("VAT workpaper ready") });
    },
    onError: (e: any) =>
      toast({
        variant: "destructive",
        title: vx("Could not create VAT workpaper"),
        description: e?.message,
      }),
  });

  // The amount fields double as a calculator: typing e.g. "7800+1850" resolves to
  // 9650 on blur. Only rewrite when the value actually contains an expression so
  // plain numbers and half-typed entries are left alone.
  const normalizeAmountField = (
    field: "taxableAmount" | "vatAmount" | "grossAmount" | "adjustmentAmount"
  ) =>
    setRowForm((form) => {
      const value = String((form as Record<string, unknown>)[field] ?? "");
      if (!/\d\s*[+\-*/]/.test(value)) return form;
      const computed = evaluateAmountExpression(value);
      if (!Number.isFinite(computed) || computed === 0) return form;
      return { ...form, [field]: String(computed) };
    });

  // A typed amount that cannot be read is an error, never a silent 0.
  const AMOUNT_FIELDS = ["taxableAmount", "vatAmount", "grossAmount", "adjustmentAmount"] as const;
  const badAmountFields = AMOUNT_FIELDS.filter(
    (field) => evaluateAmountStrict(rowForm[field]).error
  );
  const assertAmountsValid = () => {
    if (badAmountFields.length > 0) throw new Error(translateNow("components.vwAmountInvalid"));
  };
  const amountInputClass = (field: (typeof AMOUNT_FIELDS)[number]) =>
    badAmountFields.includes(field) ? "border-destructive" : "";

  const rowPayload = (overrides?: Partial<Pick<VatWorkpaperRow, "status" | "sourceMethod">>) => ({
    rowCategory: rowForm.rowCategory,
    vat201Box: rowForm.rowCategory === "manual_adjustment" ? rowForm.vat201Box : undefined,
    invoiceNumber: rowForm.invoiceNumber || null,
    documentDate: rowForm.documentDate || null,
    counterpartyName: rowForm.counterpartyName || null,
    counterpartyTrn: rowForm.counterpartyTrn || null,
    emirate: formEmirate || null,
    taxableAmount: evaluateAmountExpression(rowForm.taxableAmount), // validated by assertAmountsValid
    vatAmount: evaluateAmountExpression(rowForm.vatAmount), // validated by assertAmountsValid
    adjustmentAmount: evaluateAmountExpression(rowForm.adjustmentAmount), // validated by assertAmountsValid
    grossAmount: evaluateAmountExpression(rowForm.grossAmount), // validated by assertAmountsValid
    status: overrides?.status ?? rowForm.status,
    sourceMethod: overrides?.sourceMethod ?? rowForm.sourceMethod,
    notes: rowForm.notes || null,
    auditReason: rowForm.auditReason || null,
  });

  const resetRowForm = () => {
    setEditingRowId(null);
    setRowForm((form) => blankRowForm(form));
  };

  const formFromRow = (row: VatWorkpaperRow) => ({
    rowCategory: row.rowCategory,
    vat201Box: row.vat201Box || "box1bDubaiAmount",
    invoiceNumber: row.invoiceNumber ?? "",
    documentDate: inputDate(row.documentDate),
    counterpartyName: row.counterpartyName ?? "",
    counterpartyTrn: row.counterpartyTrn ?? "",
    emirate: row.emirate ?? client.emirate ?? "dubai",
    taxableAmount: String(row.taxableAmount ?? ""),
    vatAmount: String(row.vatAmount ?? ""),
    adjustmentAmount: String(row.adjustmentAmount ?? ""),
    grossAmount: String(row.grossAmount ?? ""),
    notes: row.notes ?? "",
    auditReason: row.auditReason ?? "",
    status: row.status,
    sourceMethod: row.sourceMethod,
  });

  const editVatRow = (row: VatWorkpaperRow) => {
    setEditingRowId(row.id);
    setWorkspaceTab("grid");
    setRowForm(formFromRow(row));
  };

  const addRowMutation = useMutation({
    networkMode: "always",
    mutationFn: () => {
      assertAmountsValid();
      return apiRequest(
        "POST",
        `/api/firm/vat-workpapers/${selectedWorkpaperId}/rows`,
        rowPayload({
          status: "approved",
          sourceMethod: "manual",
        })
      );
    },
    onMutate: captureScope,
    onSuccess: (_data, _vars, saved) => {
      refreshSavedWorkpaper(saved);
      if (sameScope(saved)) resetRowForm();
    },
    onError: (e: any, _vars, saved) => {
      refreshSavedWorkpaper(saved);
      toast({
        variant: "destructive",
        title: vx("Could not add VAT row"),
        description: unknownResultDescription(e),
      });
    },
  });

  const saveRowMutation = useMutation({
    networkMode: "always",
    mutationFn: () => {
      if (!editingRowId) throw new Error(translateNow("components.vwChooseRowFirst"));
      assertAmountsValid();
      return apiRequest(
        "PATCH",
        `/api/firm/vat-workpapers/${selectedWorkpaperId}/rows/${editingRowId}`,
        rowPayload()
      );
    },
    onMutate: captureScope,
    onSuccess: (_data, _vars, saved) => {
      refreshSavedWorkpaper(saved);
      if (sameScope(saved)) resetRowForm();
      toast({ title: translateNow("toasts.vatRowUpdated") });
    },
    onError: (e: any, _vars, saved) => {
      refreshSavedWorkpaper(saved);
      toast({
        variant: "destructive",
        title: vx("Could not update VAT row"),
        description: e?.message,
      });
    },
  });

  // The form's category applies only when the paste has no category column.
  const pastePreviewRows = useMemo(
    () =>
      parseVatPasteRows(pastedVatRows, newRowEmirate, {
        fallbackCategory: rowForm.rowCategory,
      }),
    [pastedVatRows, newRowEmirate, rowForm.rowCategory]
  );

  const pasteBadAmountRows = vatIssueRows(pastePreviewRows, "invalid_amount");
  const pasteUnknownCategoryRows = vatIssueRows(pastePreviewRows, "unknown_category");
  const pasteBlocked = pastePreviewRows.some(vatRowHasBlockingIssue);

  const importRowsMutation = useMutation({
    networkMode: "always",
    mutationFn: async () => {
      if (!selectedWorkpaperId) throw new Error(translateNow("components.vwSelectFirst"));
      const rowsToImport = pastePreviewRows;
      if (rowsToImport.length === 0) throw new Error(translateNow("components.vwPasteFirst"));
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
      // One transactional request: every row saves or none does, so a retry cannot duplicate.
      const result = await apiRequest(
        "POST",
        `/api/firm/vat-workpapers/${selectedWorkpaperId}/rows/bulk`,
        { rows: rowsToImport.map(vatRowImportPayload) }
      );
      return typeof result?.created === "number" ? result.created : rowsToImport.length;
    },
    onMutate: captureScope,
    onSuccess: (count: number, _vars, saved) => {
      refreshSavedWorkpaper(saved);
      if (sameScope(saved)) setPastedVatRows("");
      toast({
        title: translateNow("toasts.vatRowsImported2"),
        description: formatMessage(translateNow("toasts.rowsAddedAsApproved"), { count }),
      });
    },
    onError: (e: any, _vars, saved) => {
      refreshSavedWorkpaper(saved);
      toast({
        variant: "destructive",
        title: translateNow("toasts.couldNotImportVatRows"),
        description: unknownResultDescription(e),
      });
    },
  });

  const scanMutation = useMutation({
    networkMode: "always",
    mutationFn: async () => {
      if (evidenceFile && evidenceFile.size > MAX_UPLOAD_BYTES) {
        throw new Error(translateNow("serverErrors.FILE_TOO_LARGE"));
      }
      assertAmountsValid();
      const uploadedEvidence = evidenceFile
        ? {
            fileDataBase64: await readFileAsBase64(evidenceFile),
            extractedText: await readEvidenceText(evidenceFile),
          }
        : null;

      return apiRequest("POST", `/api/firm/vat-workpapers/${selectedWorkpaperId}/scan`, {
        attachment: {
          fileName:
            evidenceFile?.name ||
            (rowForm.invoiceNumber ? `${rowForm.invoiceNumber}.scan` : "vat-evidence.scan"),
          mimeType: evidenceFile?.type || "application/octet-stream",
          fileDataBase64: uploadedEvidence?.fileDataBase64,
          extractedText: rowForm.notes || uploadedEvidence?.extractedText || null,
          extractionJson: {
            source: evidenceFile ? "uploaded_evidence" : "manual_ocr_review",
            originalSize: evidenceFile?.size,
            originalLastModified: evidenceFile
              ? new Date(evidenceFile.lastModified).toISOString()
              : undefined,
          },
        },
        draftRow: rowPayload({
          status: "draft",
          sourceMethod: "ocr",
        }),
      });
    },
    onMutate: captureScope,
    onSuccess: (_data, _vars, saved) => {
      refreshSavedWorkpaper(saved);
      if (sameScope(saved)) {
        resetRowForm();
        setEvidenceFile(null);
        setEvidenceInputKey((key) => key + 1);
      }
      toast({ title: translateNow("toasts.ocrDraftRowLoggedForReview") });
    },
    onError: (e: any, _vars, saved) => {
      refreshSavedWorkpaper(saved);
      toast({
        variant: "destructive",
        title: vx("Could not log OCR draft"),
        description: unknownResultDescription(e),
      });
    },
  });

  const updateRowMutation = useMutation({
    networkMode: "always",
    mutationFn: ({ rowId, status }: { rowId: string; status: "approved" | "excluded" }) =>
      apiRequest("PATCH", `/api/firm/vat-workpapers/${selectedWorkpaperId}/rows/${rowId}`, {
        status,
      }),
    onMutate: captureScope,
    onSuccess: (_data, _vars, saved) => {
      refreshSavedWorkpaper(saved);
    },
    onError: (e: any, _vars, saved) => {
      refreshSavedWorkpaper(saved);
      toast({
        variant: "destructive",
        title: vx("Could not update VAT row"),
        description: e?.message,
      });
    },
  });

  const deleteRowMutation = useMutation({
    networkMode: "always",
    mutationFn: (rowId: string) =>
      apiRequest("DELETE", `/api/firm/vat-workpapers/${selectedWorkpaperId}/rows/${rowId}`),
    onMutate: captureScope,
    onSuccess: (_data, rowId, saved) => {
      refreshSavedWorkpaper(saved);
      if (sameScope(saved) && editingRowId === rowId) resetRowForm();
      toast({ title: translateNow("toasts.vatRowDeleted") });
    },
    onError: (e: any, _vars, saved) => {
      refreshSavedWorkpaper(saved);
      toast({
        variant: "destructive",
        title: vx("Could not delete VAT row"),
        description: e?.message,
      });
    },
  });

  const postRowMutation = useMutation({
    networkMode: "always",
    mutationFn: (rowId: string) =>
      apiRequest("POST", `/api/firm/vat-workpapers/${selectedWorkpaperId}/rows/${rowId}/post`),
    onMutate: captureScope,
    onSuccess: (_data, _vars, saved) => {
      refreshSavedWorkpaper(saved);
      toast({
        title: vx("Posted to ledger"),
        description: vx("This entry now shows in the journal, P&L and balance sheet."),
      });
    },
    onError: (e: any, _vars, saved) => {
      refreshSavedWorkpaper(saved);
      toast({
        variant: "destructive",
        title: vx("Could not post to ledger"),
        description: e?.message,
      });
    },
  });

  const recalculateMutation = useMutation({
    networkMode: "always",
    mutationFn: () =>
      apiRequest("POST", `/api/firm/vat-workpapers/${selectedWorkpaperId}/recalculate`),
    onMutate: captureScope,
    onSuccess: (_data, _vars, saved) => {
      refreshSavedWorkpaper(saved);
    },
    onError: (e: any, _vars, saved) => {
      refreshSavedWorkpaper(saved);
      toast({
        variant: "destructive",
        title: vx("Could not recalculate VAT workpaper"),
        description: e?.message,
      });
    },
  });

  const generateMutation = useMutation({
    networkMode: "always",
    mutationFn: () =>
      apiRequest("POST", `/api/firm/vat-workpapers/${selectedWorkpaperId}/generate-return`),
    onMutate: captureScope,
    onSuccess: (_data, _vars, saved) => {
      refreshSavedWorkpaper(saved);
      toast({
        title: translateNow("toasts.vatReturnGeneratedForReview"),
        description: vx("No FTA submission was performed."),
      });
    },
    onError: (e: any, _vars, saved) => {
      refreshSavedWorkpaper(saved);
      toast({
        variant: "destructive",
        title: vx("Could not generate VAT return"),
        description: e?.message,
      });
    },
  });

  // Never show a workpaper that belongs to another client, whatever the id in the URL said.
  const detail = detailQuery.data?.workpaper.companyId === client.id ? detailQuery.data : undefined;
  // T-760: a view-only client link keeps the workpaper readable; every write is refused by the server.
  // T-779: each control follows the firm role capped at the link level (as the server does).
  const { membership: firmMembership } = useFirmPermissions();
  const linkCan = (permission: Parameters<typeof workpaperLinkCan>[2]) =>
    workpaperLinkCan(firmMembership?.role, detail?.accessLevel, permission);
  const readOnly = isWorkpaperReadOnly(detail?.accessLevel) || !linkCan("documents.write");
  const canPostRows = linkCan("ledger.post");
  const canGenerateReturn = linkCan("tax.submit");
  const noLinkPermission = translateNow("components.vwLinkLacksPermission");
  const rows = detail?.rows ?? [];
  const totals = detail?.totals ?? detail?.workpaper.totalsSnapshot ?? {};
  const draftRows = rows.filter((row) => row.status === "draft");
  const approvedRows = rows.filter((row) => row.status === "approved");
  const excludedRows = rows.filter((row) => row.status === "excluded");
  const sourceBackedRows = approvedRows.filter(
    (row) => row.sourceMethod !== "manual" || row.invoiceNumber || row.counterpartyName
  );
  const { outputVat, inputVat } = vatWorkpaperTiles(totals);
  const payableVat = Number(totals.box14PayableTax ?? 0);
  // T-086: the workpaper's Box 14 is its own sum; the VAT 201 engine figure is shown beside it.
  const engineBox14 = detail?.engineBox14PayableTax ?? null;
  const box14Difference = detail?.box14Difference ?? null;
  const box14Differs = box14Difference !== null && box14Difference !== 0;
  const attachments = detail?.attachments ?? [];

  // Unsaved edits: the row form edited away from what it was loaded with (a blank new row, or the
  // row being edited), or pasted rows not yet imported. Hydrated defaults (emirate, dates) and a
  // different query string never count.
  const editedRow = editingRowId ? rows.find((row) => row.id === editingRowId) : undefined;
  const TEXT_FIELDS = [
    "invoiceNumber",
    "counterpartyName",
    "counterpartyTrn",
    "taxableAmount",
    "vatAmount",
    "adjustmentAmount",
    "grossAmount",
    "notes",
    "auditReason",
  ] as const;
  const loadedForm = editedRow ? formFromRow(editedRow) : null;
  const rowFormDirty = loadedForm
    ? [...TEXT_FIELDS, "documentDate", "rowCategory", "vat201Box", "emirate", "status"].some(
        (field) =>
          (rowForm as Record<string, unknown>)[field] !==
          (loadedForm as Record<string, unknown>)[field]
      )
    : TEXT_FIELDS.some((field) => rowForm[field] !== "");
  const leaveGuard = useUnsavedChangesGuard(
    rowFormDirty || pastedVatRows.trim() !== "" || evidenceFile !== null
  );
  // Edit and Clear touch only the row form, so pasted rows alone never make them ask.
  const guardRowForm = (action: () => void) => (rowFormDirty ? leaveGuard.guard(action) : action());
  const selectedSummary = workpapers.find((workpaper) => workpaper.id === selectedWorkpaperId);

  const downloadAttachment = async (attachment: VatWorkpaperAttachment) => {
    if (!selectedWorkpaperId || !attachment.filePath) {
      toast({
        variant: "destructive",
        title: vx("Evidence file is not downloadable"),
        description: vx("This evidence record was logged before file storage was enabled."),
      });
      return;
    }

    try {
      const response = await fetch(
        apiUrl(
          `/api/firm/vat-workpapers/${selectedWorkpaperId}/attachments/${attachment.id}/download`
        ),
        {
          credentials: "include",
        }
      );
      if (!response.ok) throw new Error(await failedDownloadMessage(response));
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = attachment.fileName;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (error: any) {
      toast({
        variant: "destructive",
        title: vx("Could not download evidence"),
        description: error?.message,
      });
    }
  };

  const importFileInputRef = useRef<HTMLInputElement | null>(null);

  const approveAllDraftsMutation = useMutation({
    networkMode: "always",
    mutationFn: () =>
      apiRequest("POST", `/api/firm/vat-workpapers/${selectedWorkpaperId}/rows/bulk-status`, {
        to: "approved",
      }),
    onMutate: captureScope,
    onSuccess: (result: { updated: number }, _vars, saved) => {
      refreshSavedWorkpaper(saved);
      toast({
        title:
          result.updated > 0
            ? formatMessage(translateNow("toasts.draftRowsApproved"), { updated: result.updated })
            : translateNow("toasts.noDraftRowsToApprove"),
        description:
          result.updated > 0
            ? vx("Totals recalculated — approved rows now flow into the VAT 201.")
            : undefined,
      });
    },
    onError: (e: any, _vars, saved) => {
      refreshSavedWorkpaper(saved);
      toast({
        variant: "destructive",
        title: vx("Bulk approve failed"),
        description: e?.message,
      });
    },
  });

  const pullFromBooksMutation = useMutation({
    networkMode: "always",
    mutationFn: () =>
      apiRequest("POST", `/api/firm/vat-workpapers/${selectedWorkpaperId}/pull-from-books`),
    onMutate: captureScope,
    onSuccess: (result: { created: number }, _vars, saved) => {
      refreshSavedWorkpaper(saved);
      toast({
        title:
          result.created > 0
            ? `${result.created} draft rows pulled from books`
            : "Books already up to date",
        description:
          result.created > 0
            ? vx(
                vx(
                  "Issued invoices and posted receipts for the period are in as drafts — review and approve."
                )
              )
            : "Every document in this period is already on the workpaper.",
      });
    },
    onError: (e: any, _vars, saved) => {
      refreshSavedWorkpaper(saved);
      toast({
        variant: "destructive",
        title: vx("Could not pull from books"),
        description: e?.message,
      });
    },
  });

  const importFileMutation = useMutation({
    networkMode: "always",
    mutationFn: async (file: File) => {
      if (file.size > MAX_UPLOAD_BYTES) {
        throw new Error(translateNow("serverErrors.FILE_TOO_LARGE"));
      }
      const fileDataBase64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
        reader.onerror = () => reject(new Error(vx("Could not read the file")));
        reader.readAsDataURL(file);
      });
      return apiRequest("POST", `/api/firm/vat-workpapers/${selectedWorkpaperId}/import-file`, {
        fileName: file.name,
        fileDataBase64,
        defaultEmirate: newRowEmirate,
      });
    },
    onMutate: captureScope,
    onSuccess: (result: { created: number }, _vars, saved) => {
      refreshSavedWorkpaper(saved);
      toast({
        title: formatMessage(translateNow("toasts.rowsImportedFromExcel"), {
          created: result.created,
        }),
      });
    },
    onError: (e: any, _vars, saved) => {
      refreshSavedWorkpaper(saved);
      toast({
        variant: "destructive",
        title: translateNow("toasts.couldNotImportWorkbook"),
        description: unknownResultDescription(e),
      });
    },
  });

  const downloadTemplate = async () => {
    try {
      const response = await fetch(apiUrl("/api/firm/vat-workpapers/template"), {
        credentials: "include",
      });
      if (!response.ok) throw new Error(await failedDownloadMessage(response));
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "muhasib-vat-workpaper-template.xlsx";
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (error: any) {
      toast({
        variant: "destructive",
        title: vx("Could not download template"),
        description: error?.message,
      });
    }
  };

  const [exportingWorkbook, setExportingWorkbook] = useState(false);
  const downloadWorkbook = async () => {
    if (!selectedWorkpaperId) return;
    setExportingWorkbook(true);
    try {
      const response = await fetch(
        apiUrl(`/api/firm/vat-workpapers/${selectedWorkpaperId}/export`),
        {
          credentials: "include",
        }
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
      toast({
        title: vx("Workpaper exported"),
        description: vx("Excel copy saved — grid plus copy-ready VAT 201 sheet."),
      });
    } catch (error: any) {
      toast({
        variant: "destructive",
        title: vx("Could not export workpaper"),
        description: error?.message,
      });
    } finally {
      setExportingWorkbook(false);
    }
  };

  return (
    <div className="space-y-4" data-testid="vat-workpaper-page">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold truncate">{client.name}</h1>
          <p className="text-sm text-muted-foreground">
            {vx(
              "Bookkeeper VAT workbook for invoice entry, scanned evidence, draft OCR review, VAT 201 totals, and copy-paste FTA filing figures. No FTA submission happens here."
            )}
          </p>
        </div>
        <Button
          variant="outline"
          onClick={() => leaveGuard.guard(onBack)}
          data-testid="button-vat-workpaper-back"
        >
          <ArrowLeft className="w-4 h-4 me-2 rtl:rotate-180" />
          <T k="pages.backToServicePlan" />
        </Button>
      </div>

      <div className="space-y-4">
        <div className="grid grid-cols-1 lg:grid-cols-[1fr_auto] gap-3">
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
            <div className="grid gap-1">
              <Label>
                <T k="pages.periodStart2" />
              </Label>
              <DatePicker value={periodStart} onChange={(v) => setPeriodStart(v)} />
            </div>
            <div className="grid gap-1">
              <Label>
                <T k="pages.periodEnd2" />
              </Label>
              <DatePicker value={periodEnd} onChange={(v) => setPeriodEnd(v)} />
            </div>
            <div className="grid gap-1">
              <Label>
                <T k="pages.dueDate2" />
              </Label>
              <DatePicker value={dueDate} onChange={(v) => setDueDate(v)} />
            </div>
            <div className="grid gap-1">
              <Label>
                <T k="pages.workpaper" />
              </Label>
              <Select
                value={selectedWorkpaperId ?? ""}
                onValueChange={(id) => {
                  if (!id || id === selectedWorkpaperId) return;
                  const switchingFromOpen = selectedWorkpaperId !== null;
                  const apply = () => {
                    if (switchingFromOpen) clearUnsavedWork();
                    setSelectedWorkpaperId(id);
                  };
                  if (switchingFromOpen) leaveGuard.guard(apply);
                  else apply();
                }}
              >
                <SelectTrigger>
                  <SelectValue placeholder={vx("Select workpaper")} />
                </SelectTrigger>
                <SelectContent>
                  {workpapers.map((workpaper) => (
                    <SelectItem key={workpaper.id} value={workpaper.id}>
                      {fx(formatPeriod(workpaper.periodStart, workpaper.periodEnd))} ·{" "}
                      {statusWord(workpaper.status)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="flex items-end gap-2">
            <Button
              onClick={() => leaveGuard.guard(() => createMutation.mutate())}
              disabled={readOnly || !periodStart || !periodEnd || createMutation.isPending}
            >
              <Plus className="w-4 h-4 me-2" />
              {vx("Create/Open")}
            </Button>
            <Button
              variant="outline"
              onClick={() => recalculateMutation.mutate()}
              disabled={readOnly || !selectedWorkpaperId || recalculateMutation.isPending}
            >
              <RefreshCw className="w-4 h-4" />
            </Button>
            <Button
              variant="outline"
              onClick={() => void downloadWorkbook()}
              disabled={!selectedWorkpaperId || exportingWorkbook}
              data-testid="button-export-workpaper"
            >
              <Download className="w-4 h-4 me-2" />
              {exportingWorkbook ? vx("Exporting…") : "Excel"}
            </Button>
            <Button
              variant="outline"
              onClick={() => pullFromBooksMutation.mutate()}
              disabled={readOnly || !selectedWorkpaperId || pullFromBooksMutation.isPending}
              data-testid="button-pull-from-books"
            >
              <BookOpen className="w-4 h-4 me-2" />
              {pullFromBooksMutation.isPending ? vx("Pulling…") : vx("Pull from books")}
            </Button>
          </div>
        </div>

        {selectedSummary || detail ? (
          <>
            <VatWorkpaperReadOnlyNote accessLevel={detail?.accessLevel} />
            <WorkpaperWarnings warnings={detail?.warnings} />
            <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-2">
              <div className="rounded-md border bg-muted/20 p-3">
                <p className="text-xs text-muted-foreground">
                  <T k="pages.status" />
                </p>
                <p className="font-semibold">
                  {statusWord(detail?.workpaper.status ?? selectedSummary?.status)}
                </p>
              </div>
              <div className="rounded-md border bg-muted/20 p-3">
                <p className="text-xs text-muted-foreground">
                  <T k="pages.approvedRows" />
                </p>
                <p className="font-semibold">{approvedRows.length}</p>
              </div>
              <div className="rounded-md border bg-muted/20 p-3">
                <p className="text-xs text-muted-foreground">{vx("Draft / excluded")}</p>
                <div className="flex items-center justify-between gap-2">
                  <p className="font-semibold">
                    {draftRows.length} / {excludedRows.length}
                  </p>
                  {draftRows.length > 0 && (
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-6 px-2 text-caption"
                      onClick={() => approveAllDraftsMutation.mutate()}
                      disabled={readOnly || approveAllDraftsMutation.isPending}
                      data-testid="button-approve-all-drafts"
                    >
                      <Check className="w-3 h-3 me-1" />
                      <T k="pages.approveAll" />
                    </Button>
                  )}
                </div>
              </div>
              <div className="rounded-md border bg-muted/20 p-3">
                <p className="text-xs text-muted-foreground">
                  <T k="pages.evidenceBacked" />
                </p>
                <p className="font-semibold">{sourceBackedRows.length}</p>
              </div>
              <div className="rounded-md border bg-muted/20 p-3">
                <p className="text-xs text-muted-foreground">{vx("Output / input VAT")}</p>
                <p className="font-semibold">
                  {formatAed(outputVat)} / {formatAed(inputVat)}
                </p>
              </div>
              <div className="rounded-md border bg-muted/20 p-3">
                <p className="text-xs text-muted-foreground">
                  <T k="pages.netPayable" />
                </p>
                <p className="font-semibold">{formatAed(payableVat)}</p>
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="vat-workpaper-box14-compare"
                >
                  <T k="components.vwWorkpaperBox14" />: {formatAed(payableVat)} ·{" "}
                  <T k="components.vwEngineBox14" />:{" "}
                  {engineBox14 === null ? "-" : formatAed(engineBox14)}
                  {detail?.engineCompanyOnly && (
                    <>
                      {" "}
                      (<T k="components.vwEngineCompanyOnly" />)
                    </>
                  )}
                </p>
                {box14Differs && (
                  <p className="text-xs text-destructive" data-testid="vat-workpaper-box14-diff">
                    <T k="components.vwBox14Differs" /> {formatAed(Math.abs(box14Difference ?? 0))}
                  </p>
                )}
              </div>
            </div>

            <Tabs value={workspaceTab} onValueChange={setWorkspaceTab} className="space-y-4">
              <TabsList>
                <TabsTrigger value="grid">
                  <T k="pages.entryGrid" />
                </TabsTrigger>
                <TabsTrigger value="drafts">
                  <T k="pages.ocrDrafts" />
                </TabsTrigger>
                <TabsTrigger value="return">{vx("VAT 201 Review")}</TabsTrigger>
                <TabsTrigger value="evidence">
                  <T k="pages.evidence" />
                </TabsTrigger>
              </TabsList>

              <TabsContent value="grid" className="space-y-4 mt-0">
                <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1.6fr)_minmax(320px,0.7fr)] gap-4">
                  <div className="rounded-md border overflow-hidden">
                    <div className="flex flex-col gap-2 border-b bg-muted/30 px-3 py-2 sm:flex-row sm:items-center sm:justify-between">
                      <div>
                        <p className="font-medium">
                          <T k="pages.invoiceAndBillEntryGrid" />
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {vx(
                            "Edit rows, approve drafts, exclude mistakes, then review totals in VAT 201 Review."
                          )}
                        </p>
                      </div>
                      <Badge variant="outline">
                        {rows.length} {rows.length === 1 ? vx("row") : vx("rows")}
                      </Badge>
                    </div>
                    <div className="overflow-x-auto">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead className="w-16">
                              <T k="pages.source" />
                            </TableHead>
                            <TableHead className="min-w-36">
                              <T k="pages.invoice" />
                            </TableHead>
                            <TableHead className="min-w-36">{vx("Date")}</TableHead>
                            <TableHead className="min-w-56">{vx("Customer / vendor")}</TableHead>
                            <TableHead className="min-w-36">{vx("TRN")}</TableHead>
                            <TableHead className="min-w-40">
                              <T k="pages.category" />
                            </TableHead>
                            <TableHead className="min-w-32">
                              <T k="pages.emirate" />
                            </TableHead>
                            <TableHead data-numeric className="min-w-28">
                              <T k="pages.taxable" />
                            </TableHead>
                            <TableHead data-numeric className="min-w-28">
                              {vx("VAT")}
                            </TableHead>
                            <TableHead data-numeric className="min-w-28">
                              <T k="pages.gross" />
                            </TableHead>
                            <TableHead className="min-w-32">
                              <T k="pages.status" />
                            </TableHead>
                            <TableHead
                              data-numeric
                              className="min-w-36 sticky end-0 bg-background z-20 shadow-[-8px_0_8px_-8px_rgba(0,0,0,0.15)]"
                            >
                              <T k="pages.actions" />
                            </TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          <TableRow className="bg-background">
                            <TableCell>
                              <Badge variant={editingRowId ? "secondary" : "outline"}>
                                {editingRowId ? vx("editing") : vx("new row")}
                              </Badge>
                            </TableCell>
                            <TableCell>
                              <Input
                                className="h-8 min-w-32"
                                placeholder="INV-1001"
                                value={rowForm.invoiceNumber}
                                onChange={(e) =>
                                  setRowForm((form) => ({
                                    ...form,
                                    invoiceNumber: e.target.value,
                                  }))
                                }
                              />
                            </TableCell>
                            <TableCell>
                              <DatePicker
                                className="h-8 min-w-32"
                                value={rowForm.documentDate}
                                onChange={(v) =>
                                  setRowForm((form) => ({
                                    ...form,
                                    documentDate: v,
                                  }))
                                }
                              />
                            </TableCell>
                            <TableCell>
                              <Input
                                className="h-8 min-w-48"
                                placeholder={vx("Customer / vendor")}
                                value={rowForm.counterpartyName}
                                onChange={(e) =>
                                  setRowForm((form) => ({
                                    ...form,
                                    counterpartyName: e.target.value,
                                  }))
                                }
                              />
                            </TableCell>
                            <TableCell>
                              <Input
                                className="h-8 min-w-32"
                                placeholder={vx("TRN")}
                                value={rowForm.counterpartyTrn}
                                onChange={(e) =>
                                  setRowForm((form) => ({
                                    ...form,
                                    counterpartyTrn: e.target.value,
                                  }))
                                }
                              />
                            </TableCell>
                            <TableCell>
                              <Select
                                value={rowForm.rowCategory}
                                onValueChange={(value) =>
                                  setRowForm((form) => ({
                                    ...form,
                                    rowCategory: value as VatRowCategory,
                                  }))
                                }
                              >
                                <SelectTrigger className="h-8 min-w-40">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  {vatRowCategories.map((category) => (
                                    <SelectItem key={category.value} value={category.value}>
                                      {vat(category.label)}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            </TableCell>
                            <TableCell>
                              <Select
                                value={formEmirate}
                                onValueChange={(value) => {
                                  if (editingRowId)
                                    setRowForm((form) => ({ ...form, emirate: value }));
                                  else setChosenNewRowEmirate(value);
                                }}
                              >
                                <SelectTrigger className="h-8 min-w-32">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  {vatEmirates.map((emirate) => (
                                    <SelectItem key={emirate.value} value={emirate.value}>
                                      {vat(emirate.label)}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            </TableCell>
                            <TableCell>
                              <Input
                                className={`h-8 min-w-24 text-end ${amountInputClass("taxableAmount")}`}
                                placeholder="0.00"
                                value={rowForm.taxableAmount}
                                onChange={(e) =>
                                  setRowForm((form) => ({
                                    ...form,
                                    taxableAmount: e.target.value,
                                  }))
                                }
                                onBlur={() => normalizeAmountField("taxableAmount")}
                                aria-invalid={badAmountFields.includes("taxableAmount")}
                                title={vx("Tip: you can type a sum like 7800+1850")}
                              />
                            </TableCell>
                            <TableCell>
                              <Input
                                className={`h-8 min-w-24 text-end ${amountInputClass("vatAmount")}`}
                                placeholder="0.00"
                                value={rowForm.vatAmount}
                                onChange={(e) =>
                                  setRowForm((form) => ({ ...form, vatAmount: e.target.value }))
                                }
                                onBlur={() => normalizeAmountField("vatAmount")}
                                aria-invalid={badAmountFields.includes("vatAmount")}
                                title={vx("Tip: you can type a sum like 7800+1850")}
                              />
                            </TableCell>
                            <TableCell>
                              <Input
                                className={`h-8 min-w-24 text-end ${amountInputClass("grossAmount")}`}
                                placeholder="0.00"
                                value={rowForm.grossAmount}
                                onChange={(e) =>
                                  setRowForm((form) => ({ ...form, grossAmount: e.target.value }))
                                }
                                onBlur={() => normalizeAmountField("grossAmount")}
                                aria-invalid={badAmountFields.includes("grossAmount")}
                                title={vx("Tip: you can type a sum like 7800+1850")}
                              />
                            </TableCell>
                            <TableCell>
                              <Select
                                value={rowForm.status}
                                onValueChange={(value) =>
                                  setRowForm((form) => ({
                                    ...form,
                                    status: value as VatWorkpaperRow["status"],
                                  }))
                                }
                              >
                                <SelectTrigger className="h-8 min-w-28">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  <SelectItem value="approved">
                                    <T k="pages.approved" />
                                  </SelectItem>
                                  <SelectItem value="draft">
                                    <T k="pages.draft" />
                                  </SelectItem>
                                  <SelectItem value="excluded">
                                    <T k="pages.excluded" />
                                  </SelectItem>
                                </SelectContent>
                              </Select>
                            </TableCell>
                            <TableCell
                              data-numeric
                              className=" sticky end-0 bg-background z-10 shadow-[-8px_0_8px_-8px_rgba(0,0,0,0.15)]"
                            >
                              <div className="flex justify-end gap-1">
                                {editingRowId ? (
                                  <Button
                                    size="sm"
                                    onClick={() => saveRowMutation.mutate()}
                                    disabled={
                                      readOnly ||
                                      !selectedWorkpaperId ||
                                      badAmountFields.length > 0 ||
                                      saveRowMutation.isPending
                                    }
                                  >
                                    {vx("Save")}
                                  </Button>
                                ) : (
                                  <Button
                                    size="sm"
                                    onClick={() => addRowMutation.mutate()}
                                    disabled={
                                      readOnly ||
                                      !selectedWorkpaperId ||
                                      badAmountFields.length > 0 ||
                                      addRowMutation.isPending
                                    }
                                  >
                                    {vx("Add")}
                                  </Button>
                                )}
                                <Button
                                  size="sm"
                                  variant="outline"
                                  onClick={() => guardRowForm(resetRowForm)}
                                >
                                  <T k="pages.clear" />
                                </Button>
                              </div>
                            </TableCell>
                          </TableRow>
                          {rows.length === 0 ? (
                            <TableRow>
                              <TableCell
                                colSpan={12}
                                className="text-sm text-muted-foreground text-center py-8"
                              >
                                {vx(
                                  "No VAT rows yet. Add invoice lines manually, paste rows from Excel, or upload evidence as OCR drafts."
                                )}
                              </TableCell>
                            </TableRow>
                          ) : (
                            rows.map((row) => (
                              <TableRow
                                key={row.id}
                                className={editingRowId === row.id ? "bg-primary/5" : undefined}
                              >
                                <TableCell>
                                  <SourceIcon
                                    method={row.sourceMethod}
                                    label={vx(row.sourceMethod)}
                                  />
                                </TableCell>
                                <TableCell>
                                  <p className="font-medium">{row.invoiceNumber || "—"}</p>
                                  <p className="text-xs text-muted-foreground">{row.vat201Box}</p>
                                </TableCell>
                                <TableCell>{fdShort(row.documentDate)}</TableCell>
                                <TableCell>
                                  <p className="max-w-56 truncate">{row.counterpartyName || "—"}</p>
                                </TableCell>
                                <TableCell className="text-xs">
                                  {row.counterpartyTrn || "—"}
                                </TableCell>
                                <TableCell className="text-sm">
                                  {vat(vatRowCategoryLabel(row.rowCategory))}
                                </TableCell>
                                <TableCell className="text-sm">{row.emirate || "—"}</TableCell>
                                <TableCell data-numeric>
                                  {formatAed(Number(row.taxableAmount ?? 0))}
                                </TableCell>
                                <TableCell data-numeric>
                                  {formatAed(Number(row.vatAmount ?? 0))}
                                </TableCell>
                                <TableCell data-numeric>
                                  {formatAed(Number(row.grossAmount ?? 0))}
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
                                    {statusWord(row.status)}
                                  </Badge>
                                </TableCell>
                                <TableCell
                                  data-numeric
                                  className={` sticky end-0 z-10 shadow-[-8px_0_8px_-8px_rgba(0,0,0,0.15)] ${
                                    editingRowId === row.id ? "bg-primary/5" : "bg-background"
                                  }`}
                                >
                                  <div className="flex justify-end gap-1">
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      disabled={readOnly}
                                      onClick={() => guardRowForm(() => editVatRow(row))}
                                    >
                                      {vx("Edit")}
                                    </Button>
                                    {row.journalEntryId ? (
                                      <Badge
                                        variant="outline"
                                        className="gap-1 text-success border-success/40"
                                        title={vx("Posted to the general ledger")}
                                      >
                                        <CheckCircle2 className="w-3.5 h-3.5" />
                                        <T k="pages.posted" />
                                      </Badge>
                                    ) : row.sourceMethod === "manual" &&
                                      POSTABLE_VAT_CATEGORIES.includes(row.rowCategory) ? (
                                      <Button
                                        size="sm"
                                        variant="outline"
                                        title={vx(
                                          vx(
                                            "Post this sale to the ledger so it shows in the journal, P&L and balance sheet"
                                          )
                                        )}
                                        disabled={
                                          readOnly || !canPostRows || postRowMutation.isPending
                                        }
                                        onClick={() => postRowMutation.mutate(row.id)}
                                      >
                                        {vx("Post")}
                                      </Button>
                                    ) : null}
                                    {row.status === "draft" ? (
                                      <>
                                        <Button
                                          size="sm"
                                          variant="outline"
                                          aria-label={`Approve ${row.invoiceNumber || "draft VAT row"}`}
                                          title={vx("Approve draft VAT row")}
                                          disabled={readOnly}
                                          onClick={() =>
                                            updateRowMutation.mutate({
                                              rowId: row.id,
                                              status: "approved",
                                            })
                                          }
                                        >
                                          <Check className="w-3.5 h-3.5" />
                                          <span className="sr-only">
                                            <T k="pages.approveDraftRow" />
                                          </span>
                                        </Button>
                                        <Button
                                          size="sm"
                                          variant="ghost"
                                          aria-label={`Exclude ${row.invoiceNumber || "draft VAT row"}`}
                                          title={vx("Exclude draft VAT row")}
                                          disabled={readOnly}
                                          onClick={() =>
                                            updateRowMutation.mutate({
                                              rowId: row.id,
                                              status: "excluded",
                                            })
                                          }
                                        >
                                          <XCircle className="w-3.5 h-3.5" />
                                          <span className="sr-only">
                                            <T k="pages.excludeDraftRow" />
                                          </span>
                                        </Button>
                                      </>
                                    ) : (
                                      <Button
                                        size="sm"
                                        variant="ghost"
                                        disabled={readOnly}
                                        onClick={() =>
                                          updateRowMutation.mutate({
                                            rowId: row.id,
                                            status:
                                              row.status === "approved" ? "excluded" : "approved",
                                          })
                                        }
                                      >
                                        {row.status === "approved" ? "Exclude" : "Approve"}
                                      </Button>
                                    )}
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      className="text-destructive hover:text-destructive"
                                      aria-label={`Delete ${row.invoiceNumber || "VAT row"}`}
                                      title={vx("Delete this row")}
                                      disabled={
                                        readOnly || !canPostRows || deleteRowMutation.isPending
                                      }
                                      onClick={async () => {
                                        if (
                                          await confirm({
                                            description: vx(
                                              "Delete this VAT row? This removes it and any attached evidence and updates the totals."
                                            ),
                                          })
                                        ) {
                                          deleteRowMutation.mutate(row.id);
                                        }
                                      }}
                                    >
                                      <Trash2 className="w-3.5 h-3.5" />
                                      <span className="sr-only">
                                        <T k="pages.deleteRow" />
                                      </span>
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

                  <div className="space-y-4">
                    <div className="rounded-md border p-3 space-y-3">
                      <div>
                        <p className="font-medium">
                          <T k="pages.rowNotesAndOverrideReason" />
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {vx(
                            "Manual adjustments must explain the audit reason before they can be saved."
                          )}
                        </p>
                      </div>
                      {rowForm.rowCategory === "manual_adjustment" && (
                        <Input
                          placeholder={vx("VAT 201 box, e.g. box9ExpensesVat")}
                          value={rowForm.vat201Box}
                          onChange={(e) =>
                            setRowForm((form) => ({ ...form, vat201Box: e.target.value }))
                          }
                        />
                      )}
                      <Input
                        placeholder={vx("Adjustment amount")}
                        value={rowForm.adjustmentAmount}
                        onChange={(e) =>
                          setRowForm((form) => ({ ...form, adjustmentAmount: e.target.value }))
                        }
                        onBlur={() => normalizeAmountField("adjustmentAmount")}
                        aria-invalid={badAmountFields.includes("adjustmentAmount")}
                        className={amountInputClass("adjustmentAmount")}
                        title={vx("Tip: you can type a sum like 7800+1850")}
                      />
                      {badAmountFields.length > 0 && (
                        <p role="alert" className="text-xs text-destructive">
                          {translateNow("components.vwAmountInvalid")}
                        </p>
                      )}
                      <Textarea
                        placeholder={vx("Notes / OCR text")}
                        value={rowForm.notes}
                        onChange={(e) => setRowForm((form) => ({ ...form, notes: e.target.value }))}
                        className="min-h-24"
                      />
                      <Textarea
                        placeholder={vx("Audit reason for overrides or manual adjustments")}
                        value={rowForm.auditReason}
                        onChange={(e) =>
                          setRowForm((form) => ({ ...form, auditReason: e.target.value }))
                        }
                        className="min-h-20"
                      />
                    </div>

                    <div className="rounded-md border p-3 space-y-3">
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                        <div>
                          <p className="font-medium">
                            <T k="pages.pasteRowsFromExcel" />
                          </p>
                          <p className="text-xs text-muted-foreground">
                            {vx(
                              "Headers are supported: category, invoice number, date, customer/vendor, TRN, emirate, taxable amount, VAT amount, gross amount, notes."
                            )}
                          </p>
                        </div>
                        <Badge variant="outline">
                          {pastePreviewRows.length} {vx("parsed")}
                        </Badge>
                      </div>
                      <Textarea
                        value={pastedVatRows}
                        onChange={(e) => setPastedVatRows(e.target.value)}
                        placeholder={
                          "category\tinvoice number\tdate\tcustomer/vendor\tTRN\temirate\ttaxable amount\tVAT amount\tgross amount\tnotes\nstandard_expense\tBILL-1001\t2026-05-18\tSupplier LLC\t100123456700003\tdubai\t1000\t50\t1050\tMay receipt"
                        }
                        className="min-h-36 tabular-nums text-xs"
                        data-testid="textarea-vat-paste-rows"
                      />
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
                      {pastePreviewRows.length > 0 && (
                        <div className="rounded-md bg-muted/40 p-2 text-xs text-muted-foreground">
                          Preview:{" "}
                          {pastePreviewRows
                            .slice(0, 3)
                            .map(
                              (row) =>
                                `${row.invoiceNumber || "No invoice"} ${formatAed(row.taxableAmount)} + VAT ${formatAed(row.vatAmount)}`
                            )
                            .join(" · ")}
                          {pastePreviewRows.length > 3
                            ? ` · +${pastePreviewRows.length - 3} more`
                            : ""}
                        </div>
                      )}
                      <div className="flex items-center gap-2">
                        <Button
                          size="sm"
                          onClick={() => importRowsMutation.mutate()}
                          disabled={
                            readOnly ||
                            !selectedWorkpaperId ||
                            pastePreviewRows.length === 0 ||
                            pasteBlocked ||
                            importRowsMutation.isPending
                          }
                        >
                          <Upload className="w-4 h-4 me-2" />
                          <T k="pages.addPastedRows" />
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => void downloadTemplate()}
                          data-testid="button-vat-template"
                        >
                          <Download className="w-4 h-4 me-2" />
                          <T k="pages.excelTemplate" />
                        </Button>
                        <input
                          ref={importFileInputRef}
                          type="file"
                          accept=".xlsx"
                          className="hidden"
                          data-testid="input-vat-import-file"
                          onChange={(e) => {
                            const file = e.target.files?.[0];
                            if (file) importFileMutation.mutate(file);
                            e.target.value = "";
                          }}
                        />
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => importFileInputRef.current?.click()}
                          disabled={
                            readOnly || !selectedWorkpaperId || importFileMutation.isPending
                          }
                          data-testid="button-vat-import-file"
                        >
                          <Upload className="w-4 h-4 me-2" />
                          {importFileMutation.isPending ? vx("Importing…") : vx("Import .xlsx")}
                        </Button>
                      </div>
                    </div>
                  </div>
                </div>
              </TabsContent>

              <TabsContent value="drafts" className="space-y-4 mt-0">
                <div className="grid grid-cols-1 xl:grid-cols-[0.8fr_1.2fr] gap-4">
                  <div className="rounded-md border p-3 space-y-3">
                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <p className="font-medium">
                          <T k="pages.uploadInvoiceOrReceiptEvidence" />
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {vx(
                            "Uploaded files create draft OCR rows. They do not count until approved."
                          )}
                        </p>
                      </div>
                      {evidenceFile ? (
                        <Badge variant="secondary">
                          {(evidenceFile.size / 1024).toFixed(1)} KB
                        </Badge>
                      ) : null}
                    </div>
                    <FileDrop
                      key={evidenceInputKey}
                      id="vat-evidence-upload"
                      accept=".pdf,.png,.jpg,.jpeg,.webp,.txt,.csv,.json,application/pdf,image/png,image/jpeg,image/webp,text/plain,text/csv,application/json"
                      inputTestId="input-vat-evidence-upload"
                      value={evidenceFile?.name}
                      onFiles={([file]) => setEvidenceFile(file ?? null)}
                      onClear={() => {
                        setEvidenceFile(null);
                        setEvidenceInputKey((key) => key + 1);
                      }}
                    />
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => scanMutation.mutate()}
                      disabled={readOnly || !selectedWorkpaperId || scanMutation.isPending}
                    >
                      <ScanLine className="w-4 h-4 me-2" />
                      <T k="pages.logOcrDraft" />
                    </Button>
                  </div>

                  <div className="rounded-md border overflow-hidden">
                    <div className="border-b bg-muted/30 px-3 py-2">
                      <p className="font-medium">
                        <T k="pages.draftReviewQueue" />
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {vx(
                          "Approve only after the bookkeeper has checked the scanned values against evidence."
                        )}
                      </p>
                    </div>
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>
                            <T k="pages.invoice" />
                          </TableHead>
                          <TableHead>
                            <T k="pages.counterparty" />
                          </TableHead>
                          <TableHead>
                            <T k="pages.category" />
                          </TableHead>
                          <TableHead data-numeric>{vx("VAT")}</TableHead>
                          <TableHead data-numeric>
                            <T k="pages.review" />
                          </TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {draftRows.length === 0 ? (
                          <TableRow>
                            <TableCell
                              colSpan={5}
                              className="text-sm text-muted-foreground text-center py-8"
                            >
                              <T k="pages.noOcrDraftsWaitingForReview" />
                            </TableCell>
                          </TableRow>
                        ) : (
                          draftRows.map((row) => (
                            <TableRow key={row.id}>
                              <TableCell>{row.invoiceNumber || "—"}</TableCell>
                              <TableCell>{row.counterpartyName || "—"}</TableCell>
                              <TableCell>{vat(vatRowCategoryLabel(row.rowCategory))}</TableCell>
                              <TableCell data-numeric>
                                {formatAed(Number(row.vatAmount ?? 0))}
                              </TableCell>
                              <TableCell data-numeric>
                                <div className="flex justify-end gap-1">
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    disabled={readOnly}
                                    onClick={() => guardRowForm(() => editVatRow(row))}
                                  >
                                    {vx("Edit")}
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    disabled={readOnly}
                                    onClick={() =>
                                      updateRowMutation.mutate({
                                        rowId: row.id,
                                        status: "approved",
                                      })
                                    }
                                  >
                                    <Check className="w-3.5 h-3.5" />
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    disabled={readOnly}
                                    onClick={() =>
                                      updateRowMutation.mutate({
                                        rowId: row.id,
                                        status: "excluded",
                                      })
                                    }
                                  >
                                    <XCircle className="w-3.5 h-3.5" />
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    className="text-muted-foreground hover:text-destructive"
                                    aria-label={`Delete ${row.invoiceNumber || "draft VAT row"}`}
                                    title={vx("Delete this draft row")}
                                    disabled={
                                      readOnly || !canPostRows || deleteRowMutation.isPending
                                    }
                                    onClick={async () => {
                                      if (
                                        await confirm({
                                          description: vx(
                                            "Delete this draft row? This removes it and any attached evidence."
                                          ),
                                        })
                                      ) {
                                        deleteRowMutation.mutate(row.id);
                                      }
                                    }}
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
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
              </TabsContent>

              <TabsContent value="return" className="space-y-4 mt-0">
                <div className="rounded-md border p-3 space-y-3">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    <div>
                      <p className="font-medium">{vx("FTA VAT 201 copy fields")}</p>
                      <p className="text-xs text-muted-foreground">
                        {vx(
                          "Approved rows are aggregated below. Copy each value into the FTA portal manually; this does not submit to FTA."
                        )}
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => recalculateMutation.mutate()}
                        disabled={readOnly || !selectedWorkpaperId || recalculateMutation.isPending}
                      >
                        <RefreshCw className="w-4 h-4 me-2" />
                        <T k="pages.recalculate" />
                      </Button>
                      {FIRM_READY_FOR_RETURN.has(
                        detail?.workpaper.status ?? selectedSummary?.status ?? ""
                      ) ? (
                        <Button
                          size="sm"
                          onClick={() => generateMutation.mutate()}
                          title={canGenerateReturn ? undefined : noLinkPermission}
                          data-testid="button-generate-return"
                          disabled={
                            readOnly ||
                            !canGenerateReturn ||
                            !selectedWorkpaperId ||
                            generateMutation.isPending
                          }
                        >
                          <FileText className="w-4 h-4 me-2" />
                          <T k="pages.generateReturn" />
                        </Button>
                      ) : (
                        <p
                          className="max-w-xs self-center text-xs text-muted-foreground"
                          data-testid="text-create-return-from-returns"
                        >
                          <T k="components.vwFirmCreateReturn" />
                        </p>
                      )}
                    </div>
                  </div>
                  <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
                    {vat201CopyGroups.map((group) => (
                      <div key={group.title} className="rounded-md border bg-background p-3">
                        <p className="text-sm font-semibold mb-2">{vat(group.title)}</p>
                        <div className="grid gap-2">
                          {group.fields.map(([key, label]) => {
                            const value = Number(totals[key] ?? 0).toFixed(2);
                            return (
                              <button
                                key={key}
                                type="button"
                                onClick={() => copyText(value)}
                                className="rounded-md border p-2 text-start hover:bg-muted/50 transition-colors"
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <span className="text-xs text-muted-foreground">
                                    {vat(label)}
                                  </span>
                                  <Copy className="w-3.5 h-3.5 text-muted-foreground" />
                                </div>
                                <p className="font-semibold mt-1">{value}</p>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </TabsContent>

              <TabsContent value="evidence" className="space-y-4 mt-0">
                <div className="rounded-md border p-3 space-y-3">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <p className="font-medium">
                        <T k="pages.evidenceFiles" />
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {vx(
                          "Uploaded invoices and receipts stay linked to VAT rows for refund support and later review."
                        )}
                      </p>
                    </div>
                    <Badge variant="outline">
                      {isAr
                        ? `${attachments.length} ${attachments.length === 1 ? "ملف" : "ملفات"}`
                        : `${attachments.length} file${attachments.length === 1 ? "" : "s"}`}
                    </Badge>
                  </div>
                  {attachments.length === 0 ? (
                    <p className="text-sm text-muted-foreground">
                      <T k="pages.noInvoiceEvidenceUploadedYet" />
                    </p>
                  ) : (
                    <div className="grid gap-2">
                      {attachments.map((attachment) => (
                        <div
                          key={attachment.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-muted/40 px-3 py-2"
                        >
                          <div className="min-w-0">
                            <p className="truncate text-sm font-medium">{attachment.fileName}</p>
                            <p className="text-xs text-muted-foreground">
                              <span dir="ltr" translate="no">
                                {attachment.mimeType || vx("file")}
                              </span>{" "}
                              · {fdShort(attachment.createdAt)}
                            </p>
                          </div>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => void downloadAttachment(attachment)}
                            disabled={!attachment.filePath}
                          >
                            <T k="pages.download" />
                          </Button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </TabsContent>
            </Tabs>
          </>
        ) : (
          <div className="rounded-md border border-dashed p-6 text-sm text-muted-foreground">
            {vx("Create a VAT workpaper to start entering VAT rows and reviewing OCR drafts.")}
          </div>
        )}
      </div>
      {confirmDialog}
      <LeaveWithoutSavingDialog
        open={leaveGuard.pending}
        onStay={leaveGuard.cancel}
        onLeave={leaveGuard.confirm}
        body={translateNow("pages.vatWorkpaperLeaveBody")}
      />
    </div>
  );
}
