import { T } from "@/components/layout/T";
import { uaeTodayAsLocalDate } from "@/lib/uae-calendar";
import {
  buildDraftBody,
  clampDeduction,
  deriveScreenFigures,
  isEmptyCalculation,
  loadFailure,
  returnsListState,
} from "@/pages/corporateTax/screenState";
import { useCtCalculation } from "@/pages/corporateTax/useCtCalculation";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { Switch } from "@/components/ui/switch";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Link } from "wouter";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { DatePicker } from "@/components/ui/date-picker";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { uaeToday } from "@shared/uae-date";
import { Badge, badgeVariants } from "@/components/ui/badge";
import { Disclosure } from "@/components/ui/disclosure";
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
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { formatMessage, useTranslation, translateNow } from "@/lib/i18n";
import { useCompanyPermission } from "@/hooks/useCompanyPermission";
import { useToast } from "@/hooks/use-toast";
import { useDefaultCompany } from "@/hooks/useDefaultCompany";
import { CtNonAedNotice } from "@/components/corporate-tax/CtNonAedNotice";
import { isNonAedBase } from "@/lib/ct-non-aed";
import { AskNajmaButton } from "@/components/firm/AskNajmaButton";
import { apiRequest, queryClient, refreshAfterWrite } from "@/lib/queryClient";
import { fiscalYearContaining } from "@/lib/fiscal-year";
import { ctFilingWindow } from "@/lib/ct-filing-window";
import { formatCurrency } from "@/lib/format";
import { Money } from "@/components/ui/money";
import { PageHeader } from "@/components/ui/page-header";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  formatDate as formatDisplayDate,
  formatDateRange,
  formatDateTime,
} from "@/lib/format-date";
import {
  FileCheck,
  Calculator,
  Loader2,
  Eye,
  CheckCircle2,
  Clock,
  Banknote,
  Trash2,
  Plus,
  RotateCcw,
  MessageSquare,
  MoreHorizontal,
  Download,
  BookOpen,
  AlertTriangle,
  ShieldCheck,
  Users,
  ClipboardCheck,
  Send,
  FilePen,
  RefreshCw,
} from "lucide-react";
import { apiUrl } from "@/lib/api";
import { failedDownloadMessage } from "@/lib/validation-messages";
import { CtYearEndPanel } from "./corporateTax/CtYearEndPanel";
import { CtAdjustmentsEditor, type CtServerFigures } from "./corporateTax/CtAdjustmentsEditor";
import { CtSbrElection } from "./corporateTax/CtSbrElection";

const ctTr = (locale: string, en: string, ar: string) => (locale === "ar" ? ar : en);

type CorporateTaxWorkpaperRowType = "revenue" | "expense";

interface CorporateTaxWorkpaperRow {
  id: string;
  label: string;
  nameAr?: string | null;
  type: CorporateTaxWorkpaperRowType;
  amount: number;
  notes?: string;
}

interface CorporateTaxWorkpaper {
  source: "manual_workpaper" | "journal_calculation";
  rows: CorporateTaxWorkpaperRow[];
  totalRevenue: number;
  totalExpenses: number;
  profitOrLoss: number;
  preparedAt: string;
}

interface CorporateTaxReturn {
  id: string;
  companyId: string;
  taxPeriodStart: string;
  taxPeriodEnd: string;
  totalRevenue: number;
  totalExpenses: number;
  totalDeductions: number;
  taxableIncome: number;
  exemptionThreshold: number;
  taxRate: number;
  taxPayable: number;
  status: string;
  filedAt: string | null;
  filedBy?: string | null;
  reviewedBy?: string | null;
  preparedBy?: string | null;
  amendmentNumber?: number;
  amendsReturnId?: string | null;
  provisionEntryId?: string | null;
  filingDeadline?: string;
  /** S1 (R12-12): estimate until reviewed; filing_ready once reviewed; filed after filing. */
  figureStatus?: "estimate" | "filing_ready" | "filed" | "superseded";
  /** Null until the return has been (re)computed; an amendment draft starts as a copy. */
  computedAt?: string | null;
  workpaper: CorporateTaxWorkpaper | null;
  notes: string | null;
  createdAt: string;
}

interface CalculationResult {
  periodStart: string;
  periodEnd: string;
  totalRevenue: number;
  totalExpenses: number;
  grossProfit: number;
  totalDeductions: number;
  taxableIncome: number;
  exemptionThreshold: number;
  taxableAmount: number;
  taxRate: number;
  taxPayable: number;
  totalAddBacks?: number;
  smallBusinessRelief?: {
    eligible: boolean;
    elected: boolean;
    applied: boolean;
    ineligibleReason?: "revenue_cap" | "prior_period_cap" | "sunset" | "qfzp" | null;
    taxPayableWithRelief?: number;
    taxPayableWithoutRelief?: number;
  };
  journalEntriesProcessed: number;
}

/** S1 (R12-12): a computed CT figure is an estimate until the return is reviewed or filed. */
function FigureBadge({ status }: { status?: string }) {
  if (status === "filing_ready") {
    return (
      <Badge variant="outline" data-testid="badge-ct-filing-ready">
        <T k="corporateTax.figureFilingReady" />
      </Badge>
    );
  }
  if (status === "filed") {
    return (
      <Badge variant="outline" data-testid="badge-ct-filed">
        <T k="corporateTax.figureFiled" />
      </Badge>
    );
  }
  if (status === "superseded") return null;
  return (
    <Badge variant="secondary" data-testid="badge-ct-estimate">
      <T k="corporateTax.figureEstimate" />
    </Badge>
  );
}

const statusBadge = (status: string) => {
  switch (status) {
    case "filed":
      return (
        <Badge variant="default" className="bg-info hover:bg-info">
          <CheckCircle2 className="w-3 h-3 me-1" />
          <T k="pages.filed" />
        </Badge>
      );
    case "paid":
      return (
        <Badge variant="default" className="bg-success hover:bg-success">
          <Banknote className="w-3 h-3 me-1" />
          <T k="corporateTax.statusPaid" />
        </Badge>
      );
    case "computed":
      return (
        <Badge variant="secondary">
          <Calculator className="w-3 h-3 me-1" />
          <T k="corporateTax.statusComputed" />
        </Badge>
      );
    case "reviewed":
      return (
        <Badge variant="outline">
          <ClipboardCheck className="w-3 h-3 me-1" />
          <T k="corporateTax.statusReviewed" />
        </Badge>
      );
    case "amended":
      return (
        <Badge variant="outline">
          <FilePen className="w-3 h-3 me-1" />
          <T k="corporateTax.statusAmended" />
        </Badge>
      );
    default:
      return (
        <Badge variant="secondary">
          <Clock className="w-3 h-3 me-1" />
          <T k="pages.draft" />
        </Badge>
      );
  }
};

const CT_EXEMPTION_THRESHOLD = 375000;
const CT_TAX_RATE = 0.09;

const defaultWorkpaperRows = (locale: string): CorporateTaxWorkpaperRow[] => [
  { id: "revenue", label: ctTr(locale, "Revenue", "الإيرادات"), type: "revenue", amount: 0 },
  { id: "cogs", label: ctTr(locale, "COGS", "تكلفة البضاعة المباعة"), type: "expense", amount: 0 },
  { id: "rent", label: ctTr(locale, "Rent", "الإيجار"), type: "expense", amount: 0 },
  { id: "transport", label: ctTr(locale, "Transport", "النقل"), type: "expense", amount: 0 },
  {
    id: "utility",
    label: ctTr(locale, "Utility bill", "فواتير المرافق"),
    type: "expense",
    amount: 0,
  },
  { id: "telephone", label: ctTr(locale, "Telephone", "الهاتف"), type: "expense", amount: 0 },
  { id: "license", label: ctTr(locale, "License", "الرخص"), type: "expense", amount: 0 },
  {
    id: "bank-charges",
    label: ctTr(locale, "Bank service charges", "الرسوم البنكية"),
    type: "expense",
    amount: 0,
  },
  {
    id: "professional-fees",
    label: ctTr(locale, "Professional fees", "الأتعاب المهنية"),
    type: "expense",
    amount: 0,
  },
  { id: "food", label: ctTr(locale, "Food", "الطعام"), type: "expense", amount: 0 },
  {
    id: "office-expenses",
    label: ctTr(locale, "Office expenses", "مصروفات المكتب"),
    type: "expense",
    amount: 0,
  },
];

const moneyInputValue = (amount: number) => (amount === 0 ? "" : String(amount));

const parseMoneyInput = (value: string) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, Math.round(parsed * 100) / 100) : 0;
};

export default function CorporateTax() {
  const { t, locale } = useTranslation();
  const { toast } = useToast();
  // E2 (J3-r2): review / file / accrue follow the role and the maker-checker rule.
  const { gate, gateApproval } = useCompanyPermission();

  const downloadBlob = async (url: string, fallbackName: string) => {
    try {
      const response = await fetch(apiUrl(url), { credentials: "include" });
      if (!response.ok) throw new Error(await failedDownloadMessage(response));
      const blob = await response.blob();
      const disposition = response.headers.get("Content-Disposition") ?? "";
      const filename = disposition.match(/filename="([^"]+)"/)?.[1] ?? fallbackName;
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = objectUrl;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(objectUrl);
    } catch (error: any) {
      toast({
        variant: "destructive",
        title: translateNow("toasts.downloadFailed"),
        description: error?.message,
      });
    }
  };

  const pullFromBooksMutation = useMutation({
    mutationFn: (id: string) =>
      apiRequest("POST", `/api/corporate-tax/returns/${id}/pull-from-books`),
    onSuccess: (result: any) => {
      refreshReturns();
      toast({
        title: formatMessage(translateNow("toasts.workpaperRowsPulledFromBooks"), {
          rows: result?.rows ?? 0,
        }),
        description: translateNow("toasts.oneRowPerIncomeExpenseAccountWith"),
      });
    },
    onError: (e: any) =>
      toast({
        variant: "destructive",
        title: translateNow("toasts.couldNotPullFromBooks"),
        description: e?.message,
      }),
  });
  const { company, companyId, isLoading: isLoadingCompany } = useDefaultCompany();
  // T-406: corporate tax is AED-only; a non-AED base currency gets a notice and no write actions.
  const nonAedBase = isNonAedBase(company as { baseCurrency?: string | null } | null | undefined);

  // Calculator state: defaults to the company's fiscal year (X4/J3), not 1 Jan - 31 Dec.
  const fyStartMonth = (company as { fiscalYearStartMonth?: number } | null | undefined)
    ?.fiscalYearStartMonth;
  const defaultFy = fiscalYearContaining(fyStartMonth, uaeTodayAsLocalDate());
  const [periodStart, setPeriodStart] = useState(defaultFy.start);
  const [periodEnd, setPeriodEnd] = useState(defaultFy.end);
  const periodTouched = useRef(false);
  const [ctTab, setCtTab] = useState("returns");
  // The adviser-review notice must stay visible whatever tab is open (docs/corporate-tax-rules.md);
  // same query key as CtCompliancePanel, so one request.
  const { data: ctProfile } = useQuery<CtProfile>({
    queryKey: [`/api/companies/${companyId}/corporate-tax/profile`],
    enabled: !!companyId,
  });
  useEffect(() => {
    if (periodTouched.current) return;
    const fy = fiscalYearContaining(fyStartMonth, uaeTodayAsLocalDate());
    setPeriodStart(fy.start);
    setPeriodEnd(fy.end);
  }, [fyStartMonth]);

  // "Record as filed" dialog (X4/J3): confirmation, EmaraTax reference and filing date,
  // and an audited soft-lock override reason when the provision lands in a closed period.
  const todayIso = uaeToday();
  const [fileTarget, setFileTarget] = useState<CorporateTaxReturn | null>(null);
  const [filingReference, setFilingReference] = useState("");
  const [filedOn, setFiledOn] = useState(todayIso);
  // T-994: Void and Send back confirm before the transition fires.
  const [confirmTransition, setConfirmTransition] = useState<{
    id: string;
    to: "computed" | "void";
  } | null>(null);
  const closeConfirmTransition = () => setConfirmTransition(null);
  const [unfileTarget, setUnfileTarget] = useState<CorporateTaxReturn | null>(null);
  const [unfileReason, setUnfileReason] = useState("");
  const openFileDialog = (r: CorporateTaxReturn) => {
    setFileTarget(r);
    setFilingReference("");
    setFiledOn(todayIso);
  };
  const [deductions, setDeductions] = useState(0);
  const silentRefetch = useRef(false);
  // The server applies the typed deduction, so the figures are re-requested once typing settles.
  const [settledDeductions, setSettledDeductions] = useState(0);
  useEffect(() => {
    const id = setTimeout(() => setSettledDeductions(clampDeduction(deductions)), 500);
    return () => clearTimeout(id);
  }, [deductions]);
  // T-566: the Small Business Relief election the preview asks the server to apply.
  const [sbrElected, setSbrElected] = useState(false);
  const {
    calculation,
    calculate,
    reset: resetCalculation,
    isPending: isCalculating,
  } = useCtCalculation<CalculationResult>({
    companyId,
    periodStart,
    periodEnd,
    deductions: settledDeductions,
    sbrElected,
    request: (requested, signal) =>
      apiRequest(
        "GET",
        `/api/companies/${requested.companyId}/corporate-tax/calculate?periodStart=${requested.periodStart}&periodEnd=${requested.periodEnd}&deductions=${requested.deductions ?? 0}${requested.sbrElected ? "&sbrElected=true" : ""}`,
        undefined,
        undefined,
        { signal }
      ),
    onSuccess: (data) => {
      if (silentRefetch.current) {
        silentRefetch.current = false;
        return;
      }
      toast({
        title: translateNow("toasts.calculationComplete"),
        description: formatMessage(translateNow("toasts.processedJournalEntries"), {
          journalEntriesProcessed: data.journalEntriesProcessed,
        }),
      });
    },
    onError: (error) => {
      silentRefetch.current = false;
      toast({
        variant: "destructive",
        title: translateNow("toasts.calculationFailed"),
        description: error?.message || translateNow("toasts.failedToCalculateCorporateTax"),
      });
    },
  });
  const [notes, setNotes] = useState("");
  const [openNotes, setOpenNotes] = useState<Set<string>>(() => new Set());
  const [workpaperRows, setWorkpaperRows] = useState<CorporateTaxWorkpaperRow[]>(() =>
    defaultWorkpaperRows(locale)
  );

  // Detail dialog
  const [viewReturn, setViewReturn] = useState<CorporateTaxReturn | null>(null);
  // The server's latest computation for the open return (from the adjustments editor).
  const [serverFigures, setServerFigures] = useState<CtServerFigures | undefined>(undefined);
  const [viewDialogOpen, setViewDialogOpen] = useState(false);

  // Fetch existing returns
  const returnsKey = ["/api/companies", companyId, "corporate-tax", "returns"];
  const refreshReturns = () => refreshAfterWrite(returnsKey);
  const returnsQuery = useQuery<CorporateTaxReturn[]>({
    queryKey: returnsKey,
    enabled: !!companyId,
  });
  const returnsState = returnsListState(returnsQuery);
  const returnsFailure = loadFailure(returnsQuery);
  const taxReturns = returnsQuery.data ?? [];

  const workpaperTotals = useMemo(() => {
    const totalRevenue = workpaperRows
      .filter((row) => row.type === "revenue")
      .reduce((sum, row) => sum + row.amount, 0);
    const totalExpenses = workpaperRows
      .filter((row) => row.type === "expense")
      .reduce((sum, row) => sum + row.amount, 0);
    return {
      totalRevenue: Math.round(totalRevenue * 100) / 100,
      totalExpenses: Math.round(totalExpenses * 100) / 100,
      profitOrLoss: Math.round((totalRevenue - totalExpenses) * 100) / 100,
    };
  }, [workpaperRows]);

  const hasManualWorkpaper = workpaperRows.some((row) => row.amount > 0 || row.notes?.trim());

  // The last figures stay on screen (and the deduction input stays mounted) while a
  // deduction-driven refetch is in flight or has failed; they are dropped on a period change.
  const periodKey = `${companyId}|${periodStart}|${periodEnd}`;
  // The election belongs to one company and period: drop it when either changes.
  const [sbrPeriodKey, setSbrPeriodKey] = useState(periodKey);
  if (sbrPeriodKey !== periodKey) {
    setSbrPeriodKey(periodKey);
    setSbrElected(false);
  }
  const [lastCalc, setLastCalc] = useState<{ key: string; calc: CalculationResult } | null>(null);
  // Adjusting state during render (as useCtCalculation does) keeps the figures from flashing.
  if (calculation && lastCalc?.calc !== calculation) {
    setLastCalc({ key: periodKey, calc: calculation });
  } else if (!calculation && lastCalc && lastCalc.key !== periodKey) {
    // T-607: a period change drops the kept figures instead of leaving them parked in state.
    setLastCalc(null);
  }
  const shownCalculation =
    calculation ?? (lastCalc && lastCalc.key === periodKey ? lastCalc.calc : null);
  const ledgerFiguresStale =
    !hasManualWorkpaper && (!calculation || deductions !== settledDeductions);

  // T-607: an explicit Calculate click is never silent (it must toast), even if a silent
  // deduction refetch was flagged and then superseded or failed.
  const handleCalculate = () => {
    silentRefetch.current = false;
    calculate();
  };

  // Re-request the server figures when the settled deduction changes after a calculation.
  const hadCalculation = useRef(false);
  const lastSettled = useRef(settledDeductions);
  useEffect(() => {
    if (calculation) hadCalculation.current = true;
  }, [calculation]);
  useEffect(() => {
    if (lastSettled.current === settledDeductions) return;
    lastSettled.current = settledDeductions;
    if (hadCalculation.current && companyId && !hasManualWorkpaper) {
      silentRefetch.current = true;
      calculate();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settledDeductions]);
  // T-566: toggling the election asks the server for the figures with and without relief.
  const lastSbr = useRef(sbrElected);
  const sbrKeyRef = useRef(periodKey);
  useEffect(() => {
    // A company/period change resets the election without the user pressing Calculate.
    if (sbrKeyRef.current !== periodKey) {
      sbrKeyRef.current = periodKey;
      lastSbr.current = sbrElected;
      return;
    }
    if (lastSbr.current === sbrElected) return;
    lastSbr.current = sbrElected;
    if (hadCalculation.current && companyId && !hasManualWorkpaper) {
      silentRefetch.current = true;
      calculate();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sbrElected]);

  const adjustedCalculation = deriveScreenFigures({
    calculation: shownCalculation,
    manual: hasManualWorkpaper ? workpaperTotals : null,
    deductions,
    periodStart,
    periodEnd,
    defaults: { exemptionThreshold: CT_EXEMPTION_THRESHOLD, taxRate: CT_TAX_RATE },
  });

  // Save as draft mutation
  const saveDraftMutation = useMutation({
    mutationFn: (body: NonNullable<ReturnType<typeof buildDraftBody>>) =>
      apiRequest("POST", `/api/companies/${companyId}/corporate-tax/returns`, body),
    onSuccess: () => {
      refreshReturns();
      toast({
        title: translateNow("toasts.draftSaved"),
        description: translateNow("toasts.corporateTaxReturnSavedAsDraft"),
      });
      resetCalculation();
      hadCalculation.current = false;
      silentRefetch.current = false;
      setLastCalc(null);
      setNotes("");
      setDeductions(0);
      setSbrElected(false);
      setWorkpaperRows(defaultWorkpaperRows(locale));
    },
    onError: (error: any) => {
      toast({
        variant: "destructive",
        title: translateNow("toasts.saveFailed"),
        description: error?.message || translateNow("toasts.failedToSaveDraft"),
      });
    },
  });

  // Eligibility is re-checked here, not only by whether the button is on screen.
  const saveDraft = () => {
    if (saveDraftMutation.isPending) return;
    // The ledger figures on screen were computed for the settled deduction: save only those.
    if (!hasManualWorkpaper && deductions !== settledDeductions) return;
    const body = buildDraftBody({
      periodStart,
      periodEnd,
      calculation,
      manual: hasManualWorkpaper ? workpaperTotals : null,
      deductions,
      rows: workpaperRows,
      notes,
      sbrElected,
    });
    if (body) saveDraftMutation.mutate(body);
  };

  // Lifecycle transitions (R08-04): computed -> reviewed -> filed -> paid; void; amend.
  const transitionMutation = useMutation({
    mutationFn: ({
      id,
      to,
      postProvision,
      filingReference: reference,
      filedOn: filedDate,
    }: {
      id: string;
      to: "computed" | "reviewed" | "filed" | "paid" | "void";
      postProvision?: boolean;
      filingReference?: string;
      filedOn?: string;
    }) =>
      // A provision that posts into a soft-locked period is handled by apiRequest: it asks for
      // the audited override reason (PeriodLockReasonDialog) and replays once with the header.
      apiRequest("POST", `/api/corporate-tax/returns/${id}/transition`, {
        to,
        ...(postProvision ? { postProvision: true } : {}),
        ...(reference ? { filingReference: reference } : {}),
        ...(filedDate ? { filedOn: filedDate } : {}),
      }),
    onSuccess: () => {
      refreshReturns();
      setFileTarget(null);
      toast({ title: t["corporateTax.statusUpdated"] });
    },
    onError: (error: Error) => {
      toast({
        variant: "destructive",
        title: t["corporateTax.statusUpdateFailed"],
        description: error?.message,
      });
    },
  });
  const amendMutation = useMutation({
    mutationFn: (id: string) =>
      apiRequest("POST", `/api/corporate-tax/returns/${id}/amend`, {
        reason: t["corporateTax.amendDefaultReason"],
      }),
    onSuccess: (data?: { recomputePending?: boolean }) => {
      refreshReturns();
      // T-160: the amendment is saved but recalculating its new draft failed; say so.
      toast({
        title: t["corporateTax.amendmentCreated"],
        ...(data?.recomputePending
          ? { description: t["corporateTax.amendmentRecomputePending"] }
          : {}),
      });
    },
    onError: (error: Error) =>
      toast({
        variant: "destructive",
        title: t["corporateTax.statusUpdateFailed"],
        description: error?.message,
      }),
  });
  const [postProvision, setPostProvision] = useState(true);
  // A4 (M2, IAS 12.12): accrue the computed tax at period end before the return is filed.
  const accrueMutation = useMutation({
    mutationFn: (id: string) => apiRequest("POST", `/api/corporate-tax/returns/${id}/accrue`, {}),
    onSuccess: (data: { accrual?: { changed?: boolean } }) => {
      refreshReturns();
      toast({
        title: data?.accrual?.changed
          ? t["corporateTax.accrued"]
          : t["corporateTax.accrualUnchanged"],
      });
    },
    onError: (error: Error) =>
      toast({
        variant: "destructive",
        title: t["corporateTax.statusUpdateFailed"],
        description: error?.message,
      }),
  });
  const unfileMutation = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) =>
      apiRequest("POST", `/api/corporate-tax/returns/${id}/unfile`, { reason }),
    onSuccess: () => {
      refreshReturns();
      setUnfileTarget(null);
      setUnfileReason("");
      toast({ title: t["corporateTax.markedNotFiled"] });
    },
    onError: (error: Error) =>
      toast({
        variant: "destructive",
        title: t["corporateTax.statusUpdateFailed"],
        description: error?.message,
      }),
  });

  const updateWorkpaperRow = (id: string, patch: Partial<CorporateTaxWorkpaperRow>) => {
    setWorkpaperRows((rows) => rows.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  };

  const addWorkpaperRow = (type: CorporateTaxWorkpaperRowType) => {
    setWorkpaperRows((rows) => [
      ...rows,
      {
        id: `${type}-${Date.now()}`,
        label: type === "revenue" ? t["corporateTax.otherRevenue"] : t["corporateTax.otherExpense"],
        type,
        amount: 0,
      },
    ]);
  };

  const removeWorkpaperRow = (id: string) => {
    setWorkpaperRows((rows) => rows.filter((row) => row.id !== id));
  };

  if (isLoadingCompany) {
    return (
      <div className="space-y-6">
        <Skeleton className="h-10 w-64" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  if (!companyId) {
    return (
      <div className="flex items-center justify-center h-64">
        <p className="text-muted-foreground">
          <T k="pageLabels.noCompanyFoundPleaseSetUpYourCompanyFirst" />
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow={t["pages.eyebrowCompliance"]}
        title={t["pages.corporateTax"]}
        description={t["corporateTax.pageSubtitle"]}
      />

      {nonAedBase && <CtNonAedNotice />}

      {/* Shared Period Selector */}
      <Card data-testid="ct-period-selector">
        <CardContent className="pt-6">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-end">
            <div className="space-y-2">
              <Label htmlFor="periodStart">
                <T k="pages.periodStart" />
              </Label>
              <DatePicker
                id="periodStart"
                value={periodStart}
                onChange={(v) => {
                  periodTouched.current = true;
                  setPeriodStart(v);
                }}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="periodEnd">
                <T k="pages.periodEnd" />
              </Label>
              <DatePicker
                id="periodEnd"
                value={periodEnd}
                onChange={(v) => {
                  periodTouched.current = true;
                  setPeriodEnd(v);
                }}
              />
            </div>
          </div>
        </CardContent>
      </Card>

      {ctProfile?.adviserReviewPending !== false && ctTab !== "profile" && (
        <div
          className="flex items-start gap-3 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm"
          data-testid="ct-adviser-review-pending"
        >
          <AlertTriangle className="w-4 h-4 mt-0.5 text-warning shrink-0" />
          <div className="space-y-2 flex-1">
            <p className="font-medium">{t["corporateTax.adviserPendingTitle"]}</p>
            <p className="text-muted-foreground">{t["corporateTax.adviserPendingBody"]}</p>
            <Button
              size="sm"
              variant="outline"
              onClick={() => setCtTab("profile")}
              data-testid="ct-adviser-go-profile"
            >
              {t["corporateTax.adviserGoToProfile"]}
            </Button>
          </div>
        </div>
      )}

      <Tabs value={ctTab} onValueChange={setCtTab} className="space-y-6">
        <TabsList aria-label={t["pages.corporateTax"]}>
          <TabsTrigger value="returns" data-testid="tab-ct-returns">
            {t["corporateTax.tabReturnsCalculator"]}
          </TabsTrigger>
          <TabsTrigger value="profile" data-testid="tab-ct-profile">
            {t["corporateTax.tabProfileYearEnd"]}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="returns" className="mt-0 space-y-6">
          {/* Returns Table */}
          <Card>
            <CardHeader>
              <CardTitle>
                <T k="pageLabels.taxReturns" />
              </CardTitle>
              <CardDescription>
                <T k="pageLabels.savedCorporateTaxReturnsAndTheirFilingStatus" />
              </CardDescription>
            </CardHeader>
            <CardContent>
              <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-md border bg-muted/30 p-3 text-sm">
                <p className="text-muted-foreground">{t["corporateTax.lifecycleHelp"]}</p>
                <label className="flex items-center gap-2">
                  <Switch checked={postProvision} onCheckedChange={setPostProvision} />
                  {t["corporateTax.postProvisionOnFiling"]}
                </label>
              </div>
              {returnsQuery.fetchStatus === "paused" && (
                <p role="status" className="py-3 text-center text-muted-foreground">
                  <T k="corporateTaxScreen.returnsPaused" />
                </p>
              )}
              {returnsFailure === "refresh" && (
                <div
                  role="status"
                  data-testid="ct-returns-refresh-error"
                  className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm"
                >
                  <span>
                    <T k="corporateTaxScreen.returnsRefreshError" />
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void returnsQuery.refetch()}
                    disabled={returnsQuery.fetchStatus === "fetching"}
                  >
                    <T k="components.errorTryAgain" />
                  </Button>
                </div>
              )}
              {returnsState === "loading" ? (
                <div className="space-y-3">
                  <Skeleton className="h-10 w-full" />
                  <Skeleton className="h-10 w-full" />
                  <Skeleton className="h-10 w-full" />
                </div>
              ) : returnsState === "error" ? (
                <div
                  role="alert"
                  className="text-center py-12 text-muted-foreground"
                  data-testid="ct-returns-error"
                >
                  <AlertTriangle className="w-12 h-12 mx-auto mb-4 text-warning" />
                  <p>
                    <T k="corporateTaxScreen.returnsLoadError" />
                  </p>
                  <Button
                    variant="outline"
                    className="mt-3"
                    onClick={() => void returnsQuery.refetch()}
                  >
                    <T k="components.errorTryAgain" />
                  </Button>
                </div>
              ) : returnsState === "empty" ? (
                <div className="text-center py-12 text-muted-foreground">
                  <FileCheck className="w-12 h-12 mx-auto mb-4 opacity-50" />
                  <p>
                    <T k="pageLabels.noCorporateTaxReturnsYet" />
                  </p>
                  <p className="text-sm">
                    <T k="pageLabels.useTheCalculatorAboveToGenerateYourFirstReturn" />
                  </p>
                </div>
              ) : returnsState === "ready" ? (
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>
                          <T k="pages.period" />
                        </TableHead>
                        <TableHead data-numeric>
                          <T k="pages.revenue" />
                        </TableHead>
                        <TableHead data-numeric>
                          <T k="pages.taxableIncome" />
                        </TableHead>
                        <TableHead data-numeric>
                          <T k="pages.taxPayable" />
                        </TableHead>
                        <TableHead>
                          <T k="pages.status" />
                        </TableHead>
                        <TableHead data-numeric>
                          <T k="pages.actions" />
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {taxReturns
                        .filter((r) => r.status !== "void")
                        .map((taxReturn) => (
                          <TableRow key={taxReturn.id}>
                            <TableCell className="font-medium" data-nowrap>
                              {formatDateRange(
                                taxReturn.taxPeriodStart,
                                taxReturn.taxPeriodEnd,
                                locale
                              )}
                            </TableCell>
                            <TableCell data-numeric>
                              <Money amount={taxReturn.totalRevenue} currency={"AED"} />
                            </TableCell>
                            <TableCell data-numeric>
                              <Money amount={taxReturn.taxableIncome} currency={"AED"} />
                            </TableCell>
                            <TableCell data-numeric className=" font-semibold">
                              <Money amount={taxReturn.taxPayable} currency={"AED"} />
                              <div>
                                <FigureBadge status={taxReturn.figureStatus} />
                              </div>
                            </TableCell>
                            <TableCell>
                              <div className="flex flex-col gap-1">
                                {statusBadge(taxReturn.status)}
                                {taxReturn.status === "draft" &&
                                  taxReturn.computedAt == null &&
                                  taxReturn.amendsReturnId != null && (
                                    <span
                                      className="text-xs text-muted-foreground"
                                      data-testid={`text-ct-draft-copied-${taxReturn.id}`}
                                    >
                                      {t["corporateTax.draftCopiedHint"]}
                                    </span>
                                  )}
                                {taxReturn.filingDeadline && (
                                  <span className="text-xs text-muted-foreground">
                                    {t["corporateTax.dueBy"]}{" "}
                                    {formatDisplayDate(taxReturn.filingDeadline, locale)}
                                  </span>
                                )}
                              </div>
                            </TableCell>
                            <TableCell data-numeric>
                              <div className="flex items-center justify-end gap-1">
                                {taxReturn.status === "draft" && (
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={() =>
                                      transitionMutation.mutate({
                                        id: taxReturn.id,
                                        to: "computed",
                                      })
                                    }
                                    disabled={nonAedBase || transitionMutation.isPending}
                                    {...gate("documents.write")}
                                    data-testid={`button-ct-compute-${taxReturn.id}`}
                                  >
                                    <Calculator className="w-4 h-4 me-2" aria-hidden />
                                    {t["corporateTax.markComputed"]}
                                  </Button>
                                )}
                                {taxReturn.status === "computed" && (
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={() =>
                                      transitionMutation.mutate({
                                        id: taxReturn.id,
                                        to: "reviewed",
                                      })
                                    }
                                    disabled={nonAedBase || transitionMutation.isPending}
                                    data-testid={`button-ct-review-${taxReturn.id}`}
                                    {...gateApproval("tax.submit", taxReturn.preparedBy)}
                                  >
                                    <ClipboardCheck className="w-4 h-4 me-2" aria-hidden />
                                    {t["corporateTax.markReviewed"]}
                                  </Button>
                                )}
                                {taxReturn.status === "reviewed" && (
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={() => openFileDialog(taxReturn)}
                                    disabled={
                                      nonAedBase ||
                                      transitionMutation.isPending ||
                                      !ctFilingWindow(taxReturn.taxPeriodEnd, todayIso).canFile
                                    }
                                    title={
                                      ctFilingWindow(taxReturn.taxPeriodEnd, todayIso).canFile
                                        ? t["corporateTax.markFiled"]
                                        : t["corporateTax.fileNotYet"]
                                    }
                                    {...gate("tax.submit")}
                                    data-testid={`button-ct-file-${taxReturn.id}`}
                                  >
                                    <Send className="w-4 h-4 me-2" aria-hidden />
                                    {t["corporateTax.markFiled"]}
                                  </Button>
                                )}
                                {taxReturn.status === "filed" && (
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={() =>
                                      transitionMutation.mutate({ id: taxReturn.id, to: "paid" })
                                    }
                                    disabled={transitionMutation.isPending}
                                    {...gate("tax.submit")}
                                    data-testid={`button-ct-paid-${taxReturn.id}`}
                                  >
                                    <Banknote className="w-4 h-4 me-2" aria-hidden />
                                    {t["corporateTax.markPaid"]}
                                  </Button>
                                )}
                                {taxReturn.status === "paid" && (
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={() => amendMutation.mutate(taxReturn.id)}
                                    disabled={nonAedBase || amendMutation.isPending}
                                    title={t["corporateTax.amend"]}
                                    {...gate("tax.submit")}
                                    data-testid={`button-ct-amend-${taxReturn.id}`}
                                  >
                                    <FilePen className="w-4 h-4 me-2" aria-hidden />
                                    {t["corporateTax.amendShort"]}
                                  </Button>
                                )}
                                <DropdownMenu modal={false}>
                                  <DropdownMenuTrigger asChild>
                                    <Button
                                      variant="ghost"
                                      size="icon"
                                      aria-label={t["pages.moreActions"]}
                                      data-testid={`button-ct-more-${taxReturn.id}`}
                                    >
                                      <MoreHorizontal className="w-4 h-4" aria-hidden />
                                    </Button>
                                  </DropdownMenuTrigger>
                                  <DropdownMenuContent align="end">
                                    <DropdownMenuItem
                                      onSelect={() => {
                                        setServerFigures(undefined);
                                        setViewReturn(taxReturn);
                                        setViewDialogOpen(true);
                                      }}
                                      data-testid={`menu-ct-view-${taxReturn.id}`}
                                    >
                                      <Eye className="w-4 h-4" aria-hidden />{" "}
                                      {t["screens.viewDetails"]}
                                    </DropdownMenuItem>
                                    <DropdownMenuItem
                                      onSelect={() =>
                                        void downloadBlob(
                                          `/api/corporate-tax/returns/${taxReturn.id}/export`,
                                          "ct-workpaper.xlsx"
                                        )
                                      }
                                      data-testid={`button-ct-export-${taxReturn.id}`}
                                    >
                                      <Download className="w-4 h-4" aria-hidden />{" "}
                                      {t["corporateTax.downloadExcelWorkpaper"]}
                                    </DropdownMenuItem>
                                    {(taxReturn.status === "draft" ||
                                      taxReturn.status === "computed") && (
                                      <DropdownMenuItem
                                        onSelect={() => pullFromBooksMutation.mutate(taxReturn.id)}
                                        disabled={nonAedBase || pullFromBooksMutation.isPending}
                                        {...gate("documents.write")}
                                        data-testid={`button-ct-pull-${taxReturn.id}`}
                                      >
                                        <RefreshCw className="w-4 h-4" aria-hidden />{" "}
                                        {t["corporateTax.pullFromBooks"]}
                                      </DropdownMenuItem>
                                    )}
                                    {(taxReturn.status === "computed" ||
                                      taxReturn.status === "reviewed") && (
                                      <DropdownMenuItem
                                        onSelect={() => accrueMutation.mutate(taxReturn.id)}
                                        disabled={nonAedBase || accrueMutation.isPending}
                                        {...gate("ledger.post")}
                                        data-testid={`button-ct-accrue-${taxReturn.id}`}
                                      >
                                        <BookOpen className="w-4 h-4" aria-hidden />{" "}
                                        {t["corporateTax.accrue"]}
                                      </DropdownMenuItem>
                                    )}
                                    {taxReturn.status === "reviewed" && (
                                      <DropdownMenuItem
                                        onSelect={() =>
                                          setConfirmTransition({ id: taxReturn.id, to: "computed" })
                                        }
                                        data-testid={`menu-ct-sendback-${taxReturn.id}`}
                                        disabled={transitionMutation.isPending}
                                        {...gate("documents.write")}
                                      >
                                        <RotateCcw className="w-4 h-4" aria-hidden />{" "}
                                        {t["corporateTax.sendBack"]}
                                      </DropdownMenuItem>
                                    )}
                                    {taxReturn.status === "filed" && (
                                      <DropdownMenuItem
                                        onSelect={() => amendMutation.mutate(taxReturn.id)}
                                        disabled={nonAedBase || amendMutation.isPending}
                                        {...gate("tax.submit")}
                                        data-testid={`button-ct-amend-${taxReturn.id}`}
                                      >
                                        <FilePen className="w-4 h-4" aria-hidden />{" "}
                                        {t["corporateTax.amend"]}
                                      </DropdownMenuItem>
                                    )}
                                    {taxReturn.status === "filed" && (
                                      <DropdownMenuItem
                                        onSelect={() => {
                                          setUnfileReason("");
                                          setUnfileTarget(taxReturn);
                                        }}
                                        disabled={unfileMutation.isPending}
                                        {...gate("tax.submit")}
                                        data-testid={`button-ct-unfile-${taxReturn.id}`}
                                      >
                                        <RotateCcw className="w-4 h-4" aria-hidden />{" "}
                                        {t["corporateTax.markNotFiled"]}
                                      </DropdownMenuItem>
                                    )}
                                    {(taxReturn.status === "draft" ||
                                      taxReturn.status === "computed") && (
                                      <DropdownMenuItem
                                        onSelect={() =>
                                          setConfirmTransition({ id: taxReturn.id, to: "void" })
                                        }
                                        data-testid={`menu-ct-void-${taxReturn.id}`}
                                        disabled={transitionMutation.isPending}
                                        {...gate("documents.write")}
                                      >
                                        <Trash2 className="w-4 h-4" aria-hidden />{" "}
                                        {t["corporateTax.voidReturn"]}
                                      </DropdownMenuItem>
                                    )}
                                  </DropdownMenuContent>
                                </DropdownMenu>
                              </div>
                            </TableCell>
                          </TableRow>
                        ))}
                    </TableBody>
                  </Table>
                </div>
              ) : null}
            </CardContent>
          </Card>

          {/* Calculator Card */}
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Calculator className="w-5 h-5" />
                <T k="pageLabels.taxCalculator" />
              </CardTitle>
              <CardDescription>{t["corporateTax.calculatorDescription"]}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-6">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <p className="text-sm text-muted-foreground">
                  {t["corporateTax.period"]}:{" "}
                  <span className="font-medium text-foreground">
                    {periodStart && periodEnd
                      ? formatDateRange(periodStart, periodEnd, locale)
                      : "—"}
                  </span>
                </p>
                <Button
                  onClick={handleCalculate}
                  disabled={nonAedBase || isCalculating || !periodStart || !periodEnd}
                  className="w-full sm:w-auto"
                >
                  {isCalculating ? (
                    <>
                      <Loader2 className="w-4 h-4 me-2 animate-spin" />
                      <T k="pageLabels.calculating" />
                    </>
                  ) : (
                    <>
                      <Calculator className="w-4 h-4 me-2" />
                      <T k="hr.calculate" />
                    </>
                  )}
                </Button>
              </div>

              {/* Calculation Results */}
              {adjustedCalculation && (
                <div className="space-y-4">
                  {ledgerFiguresStale && (
                    <div
                      role="status"
                      data-testid="ct-figures-stale"
                      className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm"
                    >
                      <T k="corporateTaxScreen.figuresOutOfDate" />
                    </div>
                  )}
                  {isEmptyCalculation(shownCalculation, hasManualWorkpaper) && (
                    <div
                      role="status"
                      data-testid="ct-empty-period"
                      className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm"
                    >
                      <T k="corporateTaxScreen.emptyPeriod" />
                    </div>
                  )}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div className="rounded-lg border p-4 space-y-3">
                      <h3 className="font-semibold text-sm text-muted-foreground">
                        <T k="pageLabels.incomeSummary" />
                      </h3>
                      <div className="flex justify-between">
                        <span>
                          <T k="pages.totalRevenue" />
                        </span>
                        <span className="font-medium">
                          <Money amount={adjustedCalculation.totalRevenue} currency={"AED"} />
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span>
                          <T k="pages.totalExpenses" />
                        </span>
                        <span className="font-medium">
                          ({formatCurrency(adjustedCalculation.totalExpenses, "AED", locale)})
                        </span>
                      </div>
                      <div className="flex justify-between border-t pt-2">
                        <span className="font-semibold">
                          <T k="corporateTax.accountingProfit" />
                        </span>
                        <span className="font-semibold">
                          <Money
                            amount={
                              adjustedCalculation.totalRevenue - adjustedCalculation.totalExpenses
                            }
                            currency={"AED"}
                          />
                        </span>
                      </div>
                    </div>

                    <div className="rounded-lg border p-4 space-y-3">
                      <h3 className="font-semibold text-sm text-muted-foreground">
                        <T k="pageLabels.taxCalculation" />
                      </h3>
                      <div className="flex justify-between items-center">
                        <span>
                          <T k="pages.deductions" />
                        </span>
                        <Input
                          type="number"
                          className="w-40 text-end"
                          value={deductions}
                          onChange={(e) =>
                            setDeductions(clampDeduction(parseFloat(e.target.value)))
                          }
                          min={0}
                          step={100}
                        />
                      </div>
                      {!hasManualWorkpaper && adjustedCalculation.totalDeductions > 0 && (
                        <div
                          className="flex justify-between"
                          data-testid="text-ct-server-deductions"
                        >
                          <span>
                            <T k="corporateTax.serverDeductions" />
                          </span>
                          <span className="font-medium">
                            <Money amount={adjustedCalculation.totalDeductions} currency={"AED"} />
                          </span>
                        </div>
                      )}
                      {!!adjustedCalculation.totalAddBacks && (
                        <div className="flex justify-between" data-testid="text-ct-total-add-backs">
                          <span>
                            <T k="corporateTax.totalAddBacks" />
                          </span>
                          <span className="font-medium">
                            <Money amount={adjustedCalculation.totalAddBacks} currency={"AED"} />
                          </span>
                        </div>
                      )}
                      <div className="flex justify-between">
                        <span>
                          <T k="pages.taxableIncome" />
                        </span>
                        <span className="font-medium">
                          <Money amount={adjustedCalculation.taxableIncome} currency={"AED"} />
                        </span>
                      </div>
                      <div className="flex justify-between text-sm text-muted-foreground">
                        <span>
                          <T k="pages.exemptionThreshold" />
                        </span>
                        <span>
                          <Money amount={adjustedCalculation.exemptionThreshold} currency={"AED"} />
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span>
                          <T k="corporateTaxScreen.taxableAmountAboveThreshold" />
                        </span>
                        <span className="font-medium">
                          <Money amount={adjustedCalculation.taxableAmount} currency={"AED"} />
                        </span>
                      </div>
                      <div className="flex justify-between text-sm text-muted-foreground">
                        <span>
                          <T k="pages.taxRate" />
                        </span>
                        <span>{Math.round(adjustedCalculation.taxRate * 10000) / 100}%</span>
                      </div>
                      <div className="flex justify-between border-t pt-2">
                        <span className="text-lg font-bold">
                          <T k="pages.taxPayable" /> <FigureBadge status="estimate" />
                        </span>
                        <span className="text-lg font-bold text-primary">
                          <Money amount={adjustedCalculation.taxPayable} currency={"AED"} />
                        </span>
                      </div>
                      {!hasManualWorkpaper && shownCalculation?.smallBusinessRelief ? (
                        <CtSbrElection
                          idPrefix="ct-preview"
                          elected={sbrElected}
                          onChange={setSbrElected}
                          disabled={isCalculating}
                          state={shownCalculation.smallBusinessRelief}
                        />
                      ) : null}
                      <p className="text-xs text-muted-foreground">
                        <T k="corporateTax.figureEstimateHint" />
                      </p>
                    </div>
                  </div>

                  <div className="text-xs text-muted-foreground">
                    {shownCalculation
                      ? formatMessage(t["corporateTaxScreen.basedOnEntries"], {
                          count: adjustedCalculation.journalEntriesProcessed,
                        })
                      : t["corporateTaxScreen.basedOnManual"]}
                  </div>

                  {/* Notes and Save */}
                  <div className="space-y-3 pt-2 border-t">
                    <div className="space-y-2">
                      <Label htmlFor="notes">
                        <T k="corporateTaxScreen.notesOptional" />
                      </Label>
                      <Textarea
                        id="notes"
                        placeholder={t["corporateTax.addAnyNotesForThis"]}
                        value={notes}
                        onChange={(e) => setNotes(e.target.value)}
                        rows={2}
                      />
                    </div>
                    <Button
                      onClick={saveDraft}
                      disabled={nonAedBase || saveDraftMutation.isPending || ledgerFiguresStale}
                      {...gate("documents.write")}
                    >
                      {saveDraftMutation.isPending ? (
                        <>
                          <Loader2 className="w-4 h-4 me-2 animate-spin" />
                          <T k="pageLabels.saving" />
                        </>
                      ) : (
                        <T k="corporateTaxScreen.saveAsDraft" />
                      )}
                    </Button>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>

          <Disclosure
            data-testid="ct-manual-workpaper"
            title={
              <span className="flex flex-wrap items-center gap-2">
                <span>{t["corporateTax.workpaperTitle"]}</span>
                {hasManualWorkpaper ? (
                  <span
                    className={badgeVariants({ variant: "outline" })}
                    data-testid="badge-ct-manual-workpaper"
                  >
                    {t["corporateTax.workpaperInUse"]}
                  </span>
                ) : null}
              </span>
            }
            forceOpen={hasManualWorkpaper}
            contentClassName="space-y-4"
          >
            <p className="text-sm text-muted-foreground">
              {t["corporateTax.workpaperDescription"]}
            </p>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm text-muted-foreground">
                {t["corporateTax.period"]}:{" "}
                <span className="font-medium text-foreground">
                  {periodStart && periodEnd ? formatDateRange(periodStart, periodEnd, locale) : "—"}
                </span>
              </p>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => addWorkpaperRow("revenue")}
                  {...gate("documents.write")}
                >
                  <Plus className="w-4 h-4 me-2" />
                  <T k="pageLabels.revenueRow" />
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => addWorkpaperRow("expense")}
                  {...gate("documents.write")}
                >
                  <Plus className="w-4 h-4 me-2" />
                  <T k="pageLabels.expenseRow" />
                </Button>
                {/* Spec 3.12: Reset lives in the overflow menu. */}
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={t["reportCenter.moreActions"]}
                      data-testid="button-workpaper-more"
                    >
                      <MoreHorizontal className="h-4 w-4" aria-hidden />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem
                      onSelect={() => setWorkpaperRows(defaultWorkpaperRows(locale))}
                    >
                      <RotateCcw className="w-4 h-4 me-2" /> <T k="pages.reset" />
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </div>

            {/* Below 768px: each worksheet line is a stacked card (description, amount, note, remove). */}
            <div className="space-y-3 md:hidden" data-testid="mobile-workpaper-list">
              {workpaperRows.map((row) => (
                <div key={row.id} className="space-y-2 rounded-md border p-3">
                  <div className="flex items-center gap-2">
                    <Input
                      value={row.label}
                      onChange={(e) => updateWorkpaperRow(row.id, { label: e.target.value })}
                      className="font-medium"
                      aria-label={`${ctTr(locale, "Workpaper line description", "وصف بند ورقة العمل")}: ${row.label}`}
                    />
                    {workpaperRows.length > 1 && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="shrink-0"
                        onClick={() => removeWorkpaperRow(row.id)}
                        {...gate("documents.write")}
                        aria-label={`${ctTr(locale, "Remove", "إزالة")} ${row.label}`}
                      >
                        <Trash2 className="w-4 h-4 text-muted-foreground" aria-hidden />
                      </Button>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="w-20 shrink-0 text-caption text-muted-foreground">
                      {row.type === "expense" ? <T k="pages.expense" /> : <T k="pages.revenue" />}
                    </span>
                    <Input
                      type="number"
                      inputMode="decimal"
                      min={0}
                      step="0.01"
                      value={moneyInputValue(row.amount)}
                      onChange={(e) =>
                        updateWorkpaperRow(row.id, { amount: parseMoneyInput(e.target.value) })
                      }
                      aria-label={`${row.label} ${ctTr(locale, "amount", "المبلغ")}`}
                      className="text-end"
                      placeholder="0.00"
                    />
                  </div>
                  <Input
                    value={row.notes ?? ""}
                    onChange={(e) => updateWorkpaperRow(row.id, { notes: e.target.value })}
                    placeholder={ctTr(
                      locale,
                      "Evidence or adjustment note",
                      "ملاحظة الدليل أو التسوية"
                    )}
                    aria-label={`${row.label} ${ctTr(locale, "note", "ملاحظة")}`}
                  />
                </div>
              ))}
              <div className="space-y-1 rounded-md bg-muted/40 p-3 text-sm">
                <div className="flex items-center justify-between gap-3">
                  <span className="font-bold">
                    <T k="pages.totals" />
                  </span>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span className="text-muted-foreground">
                    <T k="pages.expense" />
                  </span>
                  <Money amount={workpaperTotals.totalExpenses} currency={"AED"} />
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span className="text-muted-foreground">
                    <T k="pages.revenue" />
                  </span>
                  <Money amount={workpaperTotals.totalRevenue} currency={"AED"} />
                </div>
                <div className="flex items-center justify-between gap-3 border-t border-border-strong pt-1 font-semibold">
                  <span>{t["corporateTax.workpaperProfitLoss"]}</span>
                  <span
                    className={
                      workpaperTotals.profitOrLoss < 0 ? "text-negative" : "text-foreground"
                    }
                  >
                    {workpaperTotals.profitOrLoss < 0
                      ? `(${formatCurrency(Math.abs(workpaperTotals.profitOrLoss), "AED", locale)})`
                      : formatCurrency(workpaperTotals.profitOrLoss, "AED", locale)}
                  </span>
                </div>
              </div>
            </div>

            <div className="hidden overflow-x-auto rounded-md border md:block">
              <Table density="compact">
                <TableHeader>
                  <TableRow>
                    <TableHead className="min-w-[260px]">
                      {formatMessage(t["corporateTax.workpaperYear"], {
                        year:
                          new Date(periodEnd || periodStart).getFullYear() || defaultFy.fiscalYear,
                      })}
                    </TableHead>
                    <TableHead data-numeric className="min-w-[180px]">
                      <T k="pages.expense" />
                    </TableHead>
                    <TableHead data-numeric className="min-w-[180px]">
                      <T k="pages.revenue" />
                    </TableHead>
                    <TableHead className="w-[56px]">
                      <span className="sr-only">
                        <T k="pages.notes" />
                      </span>
                    </TableHead>
                    <TableHead className="w-[56px]" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {workpaperRows.map((row) => (
                    <Fragment key={row.id}>
                      <TableRow>
                        <TableCell>
                          <Input
                            value={row.label}
                            onChange={(e) => updateWorkpaperRow(row.id, { label: e.target.value })}
                            className="h-8 font-medium"
                            aria-label={`${ctTr(locale, "Workpaper line description", "وصف بند ورقة العمل")}: ${row.label}`}
                          />
                        </TableCell>
                        <TableCell>
                          {row.type === "expense" ? (
                            <Input
                              type="number"
                              inputMode="decimal"
                              min={0}
                              step="0.01"
                              value={moneyInputValue(row.amount)}
                              onChange={(e) =>
                                updateWorkpaperRow(row.id, {
                                  amount: parseMoneyInput(e.target.value),
                                })
                              }
                              aria-label={`${row.label} ${ctTr(locale, "amount", "المبلغ")}`}
                              className="h-8 text-end"
                              placeholder="0.00"
                            />
                          ) : (
                            <span className="block pe-3 text-end text-muted-foreground" aria-hidden>
                              –
                            </span>
                          )}
                        </TableCell>
                        <TableCell>
                          {row.type === "revenue" ? (
                            <Input
                              type="number"
                              inputMode="decimal"
                              min={0}
                              step="0.01"
                              value={moneyInputValue(row.amount)}
                              onChange={(e) =>
                                updateWorkpaperRow(row.id, {
                                  amount: parseMoneyInput(e.target.value),
                                })
                              }
                              aria-label={`${row.label} ${ctTr(locale, "amount", "المبلغ")}`}
                              className="h-8 text-end"
                              placeholder="0.00"
                            />
                          ) : (
                            <span className="block pe-3 text-end text-muted-foreground" aria-hidden>
                              –
                            </span>
                          )}
                        </TableCell>
                        <TableCell>
                          {/* Spec 3.12: the note opens as a row under the line (expander). */}
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            aria-expanded={openNotes.has(row.id) || Boolean(row.notes)}
                            aria-label={`${row.label} ${ctTr(locale, "note", "ملاحظة")}`}
                            onClick={() =>
                              setOpenNotes((prev) => {
                                const next = new Set(prev);
                                if (next.has(row.id)) next.delete(row.id);
                                else next.add(row.id);
                                return next;
                              })
                            }
                          >
                            <MessageSquare
                              className={`h-4 w-4 ${row.notes ? "text-foreground" : "text-muted-foreground"}`}
                              aria-hidden
                            />
                          </Button>
                        </TableCell>
                        <TableCell data-numeric>
                          {workpaperRows.length > 1 && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              onClick={() => removeWorkpaperRow(row.id)}
                              {...gate("documents.write")}
                              aria-label={`${ctTr(locale, "Remove", "إزالة")} ${row.label}`}
                            >
                              <Trash2 className="w-4 h-4 text-muted-foreground" aria-hidden />
                            </Button>
                          )}
                        </TableCell>
                      </TableRow>
                      {openNotes.has(row.id) || row.notes ? (
                        <TableRow>
                          <TableCell colSpan={5} className="pt-0">
                            <Input
                              value={row.notes ?? ""}
                              onChange={(e) =>
                                updateWorkpaperRow(row.id, { notes: e.target.value })
                              }
                              placeholder={ctTr(
                                locale,
                                "Evidence or adjustment note",
                                "ملاحظة الدليل أو التسوية"
                              )}
                              aria-label={`${row.label} ${ctTr(locale, "note", "ملاحظة")}`}
                              className="h-8"
                            />
                          </TableCell>
                        </TableRow>
                      ) : null}
                    </Fragment>
                  ))}
                  <TableRow className="bg-muted/40">
                    <TableCell className="font-bold">
                      <T k="pages.totals" />
                    </TableCell>
                    <TableCell data-numeric className="font-semibold">
                      <Money amount={workpaperTotals.totalExpenses} currency={"AED"} />
                    </TableCell>
                    <TableCell data-numeric className=" font-bold">
                      <Money amount={workpaperTotals.totalRevenue} currency={"AED"} />
                    </TableCell>
                    <TableCell colSpan={2} />
                  </TableRow>
                  <TableRow>
                    <TableCell className="font-bold">
                      {t["corporateTax.workpaperProfitLoss"]}
                    </TableCell>
                    <TableCell />
                    <TableCell
                      data-numeric
                      className={`font-semibold ${workpaperTotals.profitOrLoss < 0 ? "text-negative" : "text-foreground"}`}
                    >
                      {workpaperTotals.profitOrLoss < 0
                        ? `(${formatCurrency(Math.abs(workpaperTotals.profitOrLoss), "AED", locale)})`
                        : formatCurrency(workpaperTotals.profitOrLoss, "AED", locale)}
                    </TableCell>
                    <TableCell colSpan={2} />
                  </TableRow>
                </TableBody>
              </Table>
            </div>

            <p className="text-xs text-muted-foreground">{t["corporateTax.workpaperDisclaimer"]}</p>
          </Disclosure>
        </TabsContent>

        <TabsContent
          value="profile"
          forceMount
          className="mt-0 space-y-6 data-[state=inactive]:hidden"
        >
          <Fragment key={companyId}>
            <CtCompliancePanel companyId={companyId} />
            <CtYearEndPanel companyId={companyId} />
          </Fragment>
        </TabsContent>
      </Tabs>

      {/* View Detail Dialog */}
      <Dialog open={viewDialogOpen} onOpenChange={setViewDialogOpen}>
        <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              <T k="pageLabels.corporateTaxReturnDetails" />
            </DialogTitle>
            <DialogDescription>
              {viewReturn && (
                <>
                  {t["corporateTax.period"]}:{" "}
                  {formatDateRange(viewReturn.taxPeriodStart, viewReturn.taxPeriodEnd, locale)}
                </>
              )}
            </DialogDescription>
          </DialogHeader>
          {viewReturn && (
            <div className="space-y-3 text-sm">
              <div className="grid grid-cols-2 gap-2">
                <span className="text-muted-foreground">
                  <T k="pages.totalRevenue" />
                </span>
                <span className="text-end font-medium">
                  <Money amount={viewReturn.totalRevenue} currency={"AED"} />
                </span>

                <span className="text-muted-foreground">
                  <T k="pages.totalExpenses" />
                </span>
                <span className="text-end font-medium">
                  <Money amount={viewReturn.totalExpenses} currency={"AED"} />
                </span>

                {serverFigures ? (
                  <>
                    <span className="text-muted-foreground">
                      {t["corporateTax.adjResultAddBacks"]}
                    </span>
                    <span className="text-end font-medium" data-testid="ct-server-addbacks">
                      <Money amount={serverFigures.totalAddBacks} currency={"AED"} />
                    </span>
                  </>
                ) : null}

                <span className="text-muted-foreground">
                  <T k="pages.deductions" />
                </span>
                <span className="text-end font-medium" data-testid="ct-detail-deductions">
                  <Money
                    amount={serverFigures?.totalDeductions ?? viewReturn.totalDeductions}
                    currency={"AED"}
                  />
                </span>

                <span className="text-muted-foreground">
                  <T k="pages.taxableIncome" />
                </span>
                <span className="text-end font-medium">
                  <Money
                    amount={serverFigures?.taxableIncome ?? viewReturn.taxableIncome}
                    currency={"AED"}
                  />
                </span>

                <span className="text-muted-foreground">
                  <T k="pages.exemptionThreshold" />
                </span>
                <span className="text-end">
                  <Money amount={viewReturn.exemptionThreshold} currency={"AED"} />
                </span>

                <span className="text-muted-foreground">
                  <T k="pages.taxRate" />
                </span>
                <span className="text-end">{(viewReturn.taxRate * 100).toFixed(0)}%</span>

                <span className="font-semibold border-t pt-2">
                  <T k="pages.taxPayable" /> <FigureBadge status={viewReturn.figureStatus} />
                </span>
                <span className="text-end font-bold text-primary border-t pt-2">
                  <Money
                    amount={serverFigures?.taxPayable ?? viewReturn.taxPayable}
                    currency={"AED"}
                  />
                </span>
              </div>

              <div className="flex items-center gap-2 pt-2">
                <span className="text-muted-foreground">{t["corporateTax.status"]}:</span>
                {statusBadge(viewReturn.status)}
              </div>

              {viewReturn.filingDeadline && (
                <div className="text-muted-foreground text-xs">
                  {t["corporateTax.dueBy"]} {formatDisplayDate(viewReturn.filingDeadline, locale)}
                  {viewReturn.amendmentNumber
                    ? ` · ${t["corporateTax.amendmentLabel"]} ${viewReturn.amendmentNumber}`
                    : ""}
                </div>
              )}
              {viewReturn.filedAt && (
                <div className="text-muted-foreground text-xs">
                  {t["corporateTax.filedOn"]}: {formatDateTime(viewReturn.filedAt, locale)}
                </div>
              )}

              {viewReturn.notes && (
                <div className="pt-2 border-t">
                  <span className="text-muted-foreground text-xs">{t["pages.notes"]}:</span>
                  <p className="mt-1">{viewReturn.notes}</p>
                </div>
              )}

              {viewReturn.workpaper?.rows?.length ? (
                <div className="pt-2 border-t">
                  <span className="text-muted-foreground text-xs">
                    <T k="pages.supportingWorkpaper" />
                  </span>
                  <div className="mt-2 max-h-56 overflow-auto rounded-md border">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>
                            <T k="pages.workpaperLine" />
                          </TableHead>
                          <TableHead data-numeric>
                            <T k="pages.expense" />
                          </TableHead>
                          <TableHead data-numeric>
                            <T k="pages.revenue" />
                          </TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {viewReturn.workpaper.rows.map((row) => (
                          <TableRow key={row.id}>
                            <TableCell>{(locale === "ar" && row.nameAr) || row.label}</TableCell>
                            <TableCell data-numeric>
                              {row.type === "expense"
                                ? formatCurrency(row.amount, "AED", locale)
                                : "-"}
                            </TableCell>
                            <TableCell data-numeric>
                              {row.type === "revenue"
                                ? formatCurrency(row.amount, "AED", locale)
                                : "-"}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                </div>
              ) : null}

              <CtAdjustmentsEditor
                key={viewReturn.id}
                taxReturn={viewReturn}
                onComputation={setServerFigures}
                onUpdated={(saved) => {
                  setViewReturn((current) =>
                    current ? ({ ...current, ...saved } as CorporateTaxReturn) : current
                  );
                  // Reopening before the list refetch lands must show the saved rows, not stale ones.
                  queryClient.setQueryData<CorporateTaxReturn[]>(returnsKey, (list) =>
                    list?.map((row) =>
                      row.id === saved.id ? ({ ...row, ...saved } as CorporateTaxReturn) : row
                    )
                  );
                  refreshReturns();
                }}
              />
            </div>
          )}
          <DialogFooter>
            {viewReturn && (
              <AskNajmaButton
                companyId={companyId}
                topic="corporate_tax"
                period={formatDateRange(
                  viewReturn.taxPeriodStart,
                  viewReturn.taxPeriodEnd,
                  locale,
                  {
                    plain: true,
                  }
                )}
                reference={viewReturn.id.slice(0, 8)}
                figures={[
                  {
                    label: t["pages.totalRevenue"],
                    value: formatCurrency(viewReturn.totalRevenue, "AED", locale),
                  },
                  {
                    label: t["pages.taxableIncome"],
                    value: formatCurrency(viewReturn.taxableIncome, "AED", locale),
                  },
                  {
                    label: t["pages.taxPayable"],
                    value: formatCurrency(viewReturn.taxPayable, "AED", locale),
                  },
                ]}
                testId="button-ask-najma-ct"
              />
            )}
            <Button variant="outline" onClick={() => setViewDialogOpen(false)}>
              <T k="pages.close" />
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Record as filed (X4/J3): confirm, capture the EmaraTax reference and date */}
      <Dialog
        open={!!fileTarget}
        onOpenChange={(open) => {
          if (!open) setFileTarget(null);
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{t["corporateTax.fileDialogTitle"]}</DialogTitle>
            <DialogDescription>{t["corporateTax.fileDialogHint"]}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="ct-filing-reference">{t["corporateTax.filingReference"]}</Label>
              <Input
                id="ct-filing-reference"
                dir="ltr"
                value={filingReference}
                onChange={(e) => setFilingReference(e.target.value)}
                data-testid="input-ct-filing-reference"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="ct-filed-on">{t["corporateTax.filedOn"]}</Label>
              <DatePicker
                id="ct-filed-on"
                value={filedOn}
                min={
                  fileTarget
                    ? ctFilingWindow(fileTarget.taxPeriodEnd, todayIso).earliest
                    : undefined
                }
                max={todayIso}
                onChange={(v) => {
                  const earliest = fileTarget
                    ? ctFilingWindow(fileTarget.taxPeriodEnd, todayIso).earliest
                    : "";
                  setFiledOn(v > todayIso ? todayIso : v && v < earliest ? earliest : v);
                }}
                data-testid="input-ct-filed-on"
              />
            </div>
            {postProvision && (
              <p className="text-sm text-muted-foreground">
                {t["corporateTax.fileDialogProvision"]}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setFileTarget(null)}>
              {t["corporateTax.cancelAction"]}
            </Button>
            <Button
              disabled={
                nonAedBase ||
                transitionMutation.isPending ||
                filingReference.trim().length < 3 ||
                !filedOn
              }
              onClick={() =>
                fileTarget &&
                transitionMutation.mutate({
                  id: fileTarget.id,
                  to: "filed",
                  postProvision,
                  filingReference: filingReference.trim(),
                  filedOn,
                })
              }
              data-testid="button-ct-file-confirm"
            >
              {t["corporateTax.markFiled"]}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* T-994: confirm Void / Send back. Lives outside the row menu; one close handler clears state. */}
      <AlertDialog
        open={confirmTransition !== null}
        onOpenChange={(open) => {
          if (!open) closeConfirmTransition();
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirmTransition?.to === "void"
                ? t["corporateTax.voidConfirmTitle"]
                : t["corporateTax.sendBackConfirmTitle"]}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirmTransition?.to === "void"
                ? t["corporateTax.voidConfirmBody"]
                : t["corporateTax.sendBackConfirmBody"]}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel data-testid="button-ct-transition-cancel">
              {t["corporateTax.cancelAction"]}
            </AlertDialogCancel>
            <AlertDialogAction
              data-testid="button-ct-transition-confirm"
              onClick={() => {
                if (confirmTransition) transitionMutation.mutate(confirmTransition);
                closeConfirmTransition();
              }}
            >
              {confirmTransition?.to === "void"
                ? t["corporateTax.voidReturn"]
                : t["corporateTax.sendBack"]}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Mark not filed (X4/J3): audited undo of a mistaken filing record */}
      <Dialog
        open={!!unfileTarget}
        onOpenChange={(open) => {
          if (!open) setUnfileTarget(null);
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{t["corporateTax.markNotFiled"]}</DialogTitle>
            <DialogDescription>{t["corporateTax.unfileHint"]}</DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor="ct-unfile-reason">{t["corporateTax.unfileReason"]}</Label>
            <Textarea
              id="ct-unfile-reason"
              value={unfileReason}
              onChange={(e) => setUnfileReason(e.target.value)}
              data-testid="input-ct-unfile-reason"
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setUnfileTarget(null)}>
              {t["corporateTax.cancelAction"]}
            </Button>
            <Button
              variant="destructive"
              disabled={unfileMutation.isPending || unfileReason.trim().length < 3}
              onClick={() =>
                unfileTarget &&
                unfileMutation.mutate({ id: unfileTarget.id, reason: unfileReason.trim() })
              }
              data-testid="button-ct-unfile-confirm"
            >
              {t["corporateTax.markNotFiled"]}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export interface CtProfile {
  isQfzp: boolean;
  freeZone: string | null;
  mneGroupRevenue: number | null;
  incorporationDate: string | null;
  tradeLicenceExpiry: string | null;
  exciseRegistered: boolean;
  einvoicingRevenueBand: "ge_50m" | "lt_50m" | null;
  adviserConfirmedAt: string | null;
  adviserName: string | null;
  adviserReviewPending: boolean;
}

interface RelatedParty {
  id: string;
  name: string;
  relationship: "related_party" | "connected_person";
  jurisdiction: string | null;
  transactionValue: number;
}

/**
 * CT profile (QFZP, compliance settings), adviser confirmation and the
 * related-party register (W4-A: R08-15, R08-17, R08-21).
 */
export function CtCompliancePanel({ companyId }: { companyId: string }) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const profileKey = [`/api/companies/${companyId}/corporate-tax/profile`];
  const partiesKey = [`/api/companies/${companyId}/corporate-tax/related-parties`];
  const { data: profile } = useQuery<CtProfile>({ queryKey: profileKey });
  const partiesQuery = useQuery<RelatedParty[]>({ queryKey: partiesKey });
  const parties = partiesQuery.data ?? [];
  // T-1012: the band is set in e-invoicing settings; this screen only shows what the resolver uses.
  const { data: einvoiceSettings, isError: bandFailed } = useQuery<{
    effectiveBand?: string | null;
    effectiveBandSource?: string | null;
  }>({ queryKey: ["/api/companies", companyId, "einvoicing", "settings"], enabled: !!companyId });
  const effectiveBand = einvoiceSettings?.effectiveBand ?? null;
  const bandStored = einvoiceSettings?.effectiveBandSource === "stored";
  const bandLoaded = !!einvoiceSettings && !bandFailed && "effectiveBand" in einvoiceSettings;
  const effectiveBandLabel = !bandLoaded
    ? "—"
    : effectiveBand === "large"
      ? t["corporateTax.einvoicingBandLarge"]
      : effectiveBand === "standard"
        ? t["corporateTax.einvoicingBandSmall"]
        : effectiveBand === "government"
          ? t["corporateTax.einvoicingBandGovernment"]
          : t["corporateTax.einvoicingBandNotSet"];
  const [adviserName, setAdviserName] = useState("");
  const [partyName, setPartyName] = useState("");
  const [partyValue, setPartyValue] = useState("");
  const [partyKind, setPartyKind] = useState<RelatedParty["relationship"]>("related_party");

  const onError = (e: Error) =>
    toast({ variant: "destructive", title: t["corporateTax.saveFailed"], description: e.message });

  const saveProfile = useMutation({
    mutationFn: (patch: Partial<CtProfile>) =>
      apiRequest("PUT", `/api/companies/${companyId}/corporate-tax/profile`, patch),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: profileKey });
      toast({ title: t["corporateTax.profileSaved"] });
    },
    onError,
  });

  const confirmAdviser = useMutation({
    mutationFn: () =>
      apiRequest("POST", `/api/companies/${companyId}/corporate-tax/profile/adviser-confirmation`, {
        adviserName,
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: profileKey });
      setAdviserName("");
      toast({ title: t["corporateTax.adviserConfirmed"] });
    },
    onError,
  });

  const addParty = useMutation({
    mutationFn: () =>
      apiRequest("POST", `/api/companies/${companyId}/corporate-tax/related-parties`, {
        name: partyName,
        relationship: partyKind,
        transactionValue: Number(partyValue) || 0,
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: partiesKey });
      setPartyName("");
      setPartyValue("");
    },
    onError,
  });

  const removeParty = useMutation({
    mutationFn: (id: string) =>
      apiRequest("DELETE", `/api/companies/${companyId}/corporate-tax/related-parties/${id}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: partiesKey }),
    onError,
  });

  const total = parties
    .filter((p) => p.relationship === "related_party")
    .reduce((s, p) => s + p.transactionValue, 0);
  const relatedHasInput = partyName.trim() !== "" || partyValue !== "";
  const relatedStateText = partiesQuery.isPending
    ? t["corporateTax.optionsLoading"]
    : partiesQuery.isError && parties.length === 0
      ? t["corporateTax.optionsLoadFailed"]
      : parties.length > 0
        ? formatMessage(t["corporateTax.optionsRecordedCount"], { count: parties.length })
        : t["corporateTax.optionsNoneRecorded"];

  return (
    <Card data-testid="ct-compliance-panel">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <ShieldCheck className="w-5 h-5" />
          {t["corporateTax.profileTitle"]}
        </CardTitle>
        <CardDescription>{t["corporateTax.profileDescription"]}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        {profile?.adviserReviewPending !== false ? (
          <div
            className="flex items-start gap-3 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm"
            data-testid="ct-adviser-confirmation-form"
          >
            <AlertTriangle className="w-4 h-4 mt-0.5 text-warning shrink-0" />
            <div className="space-y-2 flex-1">
              <p className="font-medium">{t["corporateTax.adviserPendingTitle"]}</p>
              <p className="text-muted-foreground">{t["corporateTax.adviserPendingBody"]}</p>
              <div className="flex flex-wrap gap-2">
                <Input
                  className="max-w-xs"
                  value={adviserName}
                  onChange={(e) => setAdviserName(e.target.value)}
                  placeholder={t["corporateTax.adviserNamePlaceholder"]}
                  aria-label={t["corporateTax.adviserNamePlaceholder"]}
                />
                <Button
                  size="sm"
                  onClick={() => confirmAdviser.mutate()}
                  disabled={adviserName.trim().length < 2 || confirmAdviser.isPending}
                >
                  {t["corporateTax.recordAdviserConfirmation"]}
                </Button>
              </div>
            </div>
          </div>
        ) : (
          <Badge variant="success">
            {t["corporateTax.adviserConfirmedBy"]} {profile.adviserName}
          </Badge>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {(profile === undefined || profile.isQfzp === true) && (
            <div className="flex items-start justify-between gap-3 rounded-md border p-3">
              <div className="space-y-1.5">
                <Label htmlFor="ct-qfzp">{t["corporateTax.qfzpLabel"]}</Label>
                {profile?.isQfzp === true && (
                  <div
                    className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-2 text-xs text-foreground"
                    data-testid="ct-qfzp-warning"
                  >
                    <AlertTriangle
                      className="w-4 h-4 mt-0.5 text-warning shrink-0"
                      aria-hidden="true"
                    />
                    <span>{t["corporateTax.qfzpWarning"]}</span>
                  </div>
                )}
              </div>
              <Switch
                id="ct-qfzp"
                data-testid="ct-qfzp"
                checked={profile?.isQfzp === true}
                disabled={profile === undefined || saveProfile.isPending}
                onCheckedChange={(checked) => saveProfile.mutate({ isQfzp: checked })}
              />
            </div>
          )}
          <div className="flex items-center justify-between rounded-md border p-3">
            <div>
              <Label htmlFor="ct-excise">{t["corporateTax.exciseLabel"]}</Label>
              <p className="text-xs text-muted-foreground">{t["corporateTax.exciseHelp"]}</p>
            </div>
            <Switch
              id="ct-excise"
              checked={profile?.exciseRegistered === true}
              onCheckedChange={(checked) => saveProfile.mutate({ exciseRegistered: checked })}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="ct-incorporation">{t["corporateTax.incorporationDate"]}</Label>
            <DatePicker
              id="ct-incorporation"
              value={profile?.incorporationDate ?? ""}
              onChange={(v) =>
                v !== (profile?.incorporationDate ?? "") &&
                saveProfile.mutate({ incorporationDate: v || null })
              }
            />
            <p className="text-xs text-muted-foreground">
              {t["corporateTax.incorporationDateHelp"]}
            </p>
          </div>
          <div className="space-y-1">
            <Label htmlFor="ct-licence">{t["corporateTax.tradeLicenceExpiry"]}</Label>
            <DatePicker
              id="ct-licence"
              value={profile?.tradeLicenceExpiry ?? ""}
              onChange={(v) =>
                v !== (profile?.tradeLicenceExpiry ?? "") &&
                saveProfile.mutate({ tradeLicenceExpiry: v || null })
              }
            />
          </div>
          <div className="space-y-1" data-testid="ct-einvoicing-band">
            <Label>{t["corporateTax.einvoicingBand"]}</Label>
            <p className="text-sm" data-testid="ct-einvoicing-band-value">
              {effectiveBandLabel}
              {bandLoaded && effectiveBand && !bandStored
                ? ` (${t["corporateTax.einvoicingBandSuggested"]})`
                : ""}
            </p>
            <Link
              href="/settings/einvoicing"
              className="text-sm underline"
              data-testid="ct-einvoicing-band-link"
            >
              {bandLoaded && effectiveBand && !bandStored
                ? t["corporateTax.einvoicingBandConfirm"]
                : t["corporateTax.einvoicingBandChange"]}
            </Link>
          </div>
        </div>

        <Disclosure
          data-testid="ct-options-related"
          title={
            <span className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-normal text-muted-foreground">
                {t["corporateTax.accountantOptions"]}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <Users className="w-4 h-4 shrink-0" aria-hidden />
                {t["corporateTax.relatedPartiesTitle"]}
              </span>
              <span
                className={badgeVariants({ variant: "outline" })}
                data-testid="ct-options-state-related"
              >
                {relatedStateText}
              </span>
            </span>
          }
          headingLevel={3}
          forceOpen={partiesQuery.isPending || partiesQuery.isError || parties.length > 0}
          latchOpen={relatedHasInput}
          contentClassName="space-y-3"
        >
          {partiesQuery.isError && (
            <div
              role="alert"
              data-testid="ct-related-parties-error"
              className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm"
            >
              <span>
                {parties.length > 0
                  ? t["corporateTax.optionsRefreshFailed"]
                  : t["corporateTax.relatedPartiesLoadError"]}
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void partiesQuery.refetch()}
                disabled={partiesQuery.fetchStatus === "fetching"}
              >
                {t["components.errorTryAgain"]}
              </Button>
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">{t["corporateTax.relatedPartiesHelp"]}</p>
            <span className="text-sm text-muted-foreground">
              {t["corporateTax.relatedPartiesTotal"]} <Money amount={total} currency={"AED"} />
            </span>
          </div>
          <div className="flex flex-wrap gap-2">
            <Input
              className="max-w-xs"
              value={partyName}
              onChange={(e) => setPartyName(e.target.value)}
              placeholder={t["corporateTax.partyName"]}
              aria-label={t["corporateTax.partyName"]}
            />
            <Select
              value={partyKind}
              onValueChange={(value) => setPartyKind(value as RelatedParty["relationship"])}
            >
              <SelectTrigger className="w-48" aria-label={t["corporateTax.partyRelationship"]}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="related_party">{t["corporateTax.relatedParty"]}</SelectItem>
                <SelectItem value="connected_person">
                  {t["corporateTax.connectedPerson"]}
                </SelectItem>
              </SelectContent>
            </Select>
            <Input
              className="max-w-[180px]"
              type="number"
              min={0}
              value={partyValue}
              onChange={(e) => setPartyValue(e.target.value)}
              placeholder={t["corporateTax.partyValue"]}
              aria-label={t["corporateTax.partyValue"]}
            />
            <Button
              size="sm"
              variant="outline"
              onClick={() => addParty.mutate()}
              disabled={!partyName.trim() || addParty.isPending}
            >
              {t["corporateTax.addParty"]}
            </Button>
          </div>
          {parties.length > 0 && (
            <ul className="divide-y rounded-md border text-sm">
              {parties.map((p) => (
                <li key={p.id} className="flex items-center justify-between px-3 py-2">
                  <span>
                    {p.name}{" "}
                    <span className="text-muted-foreground">
                      (
                      {p.relationship === "related_party"
                        ? t["corporateTax.relatedParty"]
                        : t["corporateTax.connectedPerson"]}
                      )
                    </span>
                  </span>
                  <span className="flex items-center gap-2">
                    <Money amount={p.transactionValue} currency={"AED"} />
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => removeParty.mutate(p.id)}
                      aria-label={t["corporateTax.removeParty"]}
                    >
                      <Trash2 className="w-4 h-4 text-muted-foreground" aria-hidden />
                    </Button>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Disclosure>
      </CardContent>
    </Card>
  );
}
