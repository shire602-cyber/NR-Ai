import { T } from "@/components/layout/T";
import { FileDrop } from "@/components/ui/file-drop";
import { PageHeader } from "@/components/ui/page-header";
import { formatMessage, useTranslation, translateNow } from "@/lib/i18n";
import { ensureServerErrorCopy, localizeApiError } from "@/lib/validation-messages";
import { monthName, vatCloseGroups } from "@/lib/month-labels";
import { cn } from "@/lib/utils";
import { useMemo, useState } from "react";
import { Money } from "@/components/ui/money";
import { LoadErrorState } from "@/components/ui/load-error-state";
import { useFirmPermissions } from "@/hooks/useFirmPermissions";
import { FIRM_UI_PERMISSIONS } from "@shared/access";
import { matchesSearchText } from "@shared/arabic-text";
import { RowActions } from "@/components/ui/row-actions";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { StatCard } from "@/components/ui/stat-card";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useLocation } from "wouter";
import {
  Building2,
  Plus,
  Search,
  Calendar,
  BookOpen,
  Upload,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  AlertTriangle,
  FolderOpen,
  SlidersHorizontal,
  TrendingUp,
  UserCheck,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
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
import { useToast } from "@/hooks/use-toast";
import { ApiError, apiRequest, queryClient } from "@/lib/queryClient";
import {
  CLIENT_SERVICE_OPTIONS,
  DEFAULT_CLIENT_SERVICE_CODES,
  type ClientServiceCode,
} from "@shared/client-services";
import {
  CLIENT_IMPORT_FILE_TYPES,
  isClientImportFileName,
  type ClientImportResult,
  type ClientImportRowErrorCode,
} from "@shared/firm-client-import";
import { useActiveCompany } from "@/components/ActiveCompanyProvider";
import type {
  BookkeeperDashboard,
  BookkeeperPriority,
  ClientWithStats,
  FirmOverview,
} from "./portfolio/types";
import {
  attentionClientCount,
  formatDays,
  hasClientService,
  ownerPreview,
} from "./portfolio/helpers";
import { PriorityBadge, ServiceScopeBadges, StatusBadge } from "./portfolio/badges";
import { useFirmText } from "./portfolio/text";

interface AddClientFormData {
  name: string;
  trnVatNumber: string;
  industry: string;
  legalStructure: string;
  contactEmail: string;
  contactPhone: string;
  businessAddress: string;
  emirate: string;
  vatFilingFrequency: string;
  vatPeriodStartMonth: string;
  fiscalYearStartMonth: string;
  corporateTaxId: string;
  serviceScope: ClientServiceCode[];
}

const emptyForm: AddClientFormData = {
  name: "",
  trnVatNumber: "",
  industry: "",
  legalStructure: "",
  contactEmail: "",
  contactPhone: "",
  businessAddress: "",
  emirate: "dubai",
  vatFilingFrequency: "quarterly",
  vatPeriodStartMonth: "auto",
  fiscalYearStartMonth: "1",
  corporateTaxId: "",
  serviceScope: [...DEFAULT_CLIENT_SERVICE_CODES],
};

type PortfolioSort = "default" | "name" | "deadline" | "health";
const PAGE_SIZE = 25;
const PRIORITY_RANK: Record<string, number> = { critical: 3, attention: 2, on_track: 1 };

const HEALTH_BADGE_BY_PRIORITY: Record<
  BookkeeperPriority,
  { variant: "success" | "warning" | "danger"; labelKey: string }
> = {
  on_track: { variant: "success", labelKey: "pages.healthy" },
  attention: { variant: "warning", labelKey: "pages.needsAttention" },
  critical: { variant: "danger", labelKey: "pages.critical" },
};

function ClientHealthBadge({ priority }: { priority: BookkeeperPriority }) {
  const { variant, labelKey } = HEALTH_BADGE_BY_PRIORITY[priority];
  return (
    <Badge variant={variant} dot>
      <T k={labelKey} />
    </Badge>
  );
}

type QuickFilter =
  | "all"
  | "critical"
  | "attention"
  | "vat-due"
  | "vat-group-1"
  | "vat-group-2"
  | "vat-group-3"
  | "close-blocked"
  | "unassigned"
  | "no-docs";

const VAT_GROUP_FILTERS: Array<{
  filter: QuickFilter;
  cohortKey: string;
  periodStartMonth: number;
  groupNumber: number;
  closeMonths: readonly number[];
}> = [
  {
    filter: "vat-group-1",
    cohortKey: "jan_apr_jul_oct",
    periodStartMonth: 1,
    groupNumber: 1,
    closeMonths: [1, 4, 7, 10],
  },
  {
    filter: "vat-group-2",
    cohortKey: "feb_may_aug_nov",
    periodStartMonth: 2,
    groupNumber: 2,
    closeMonths: [2, 5, 8, 11],
  },
  {
    filter: "vat-group-3",
    cohortKey: "mar_jun_sep_dec",
    periodStartMonth: 3,
    groupNumber: 3,
    closeMonths: [3, 6, 9, 12],
  },
];

const vatGroupFilterByQuickFilter = new Map(
  VAT_GROUP_FILTERS.map((filter) => [filter.filter, filter])
);

const importFailureCopy = new Map([
  ["CLIENT_IMPORT_FILE_TYPE", "firmOps.importFileTypeError"],
  ["CLIENT_IMPORT_UNREADABLE", "firmOps.importUnreadable"],
  ["CLIENT_IMPORT_EMPTY", "firmOps.importEmpty"],
  ["CLIENT_IMPORT_TOO_MANY_ROWS", "firmOps.importTooManyRows"],
]);

const importRowErrorCopy: Record<ClientImportRowErrorCode, string> = {
  NAME_REQUIRED: "firmOps.importNameRequired",
  INVALID_ROW: "firmOps.importInvalidRow",
  DUPLICATE_ROW: "firmOps.importDuplicateRow",
  DUPLICATE_CLIENT: "firmOps.importDuplicateClient",
  ROW_FAILED: "firmOps.importRowFailed",
};

const importFieldCopy = new Map([
  ["trnVatNumber", "firmOps.trnVatNumber"],
  ["contactEmail", "pages.contactEmail"],
  ["vatPeriodStartMonth", "pages.vatCloseGroup"],
  ["fiscalYearStartMonth", "pages.financialYearStart"],
  ["serviceScope", "pages.services"],
]);

export default function ClientPortfolio() {
  const [, navigate] = useLocation();
  const { toast } = useToast();
  const { t, locale } = useTranslation();
  const { b, fx, fdShort } = useFirmText();
  const { setActiveClientCompany } = useActiveCompany();
  const [search, setSearch] = useState("");
  const [quickFilter, setQuickFilter] = useState<QuickFilter>("all");
  const [addOpen, setAddOpen] = useState(false);
  const [additionalDetailsOpen, setAdditionalDetailsOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importResult, setImportResult] = useState<ClientImportResult | null>(null);
  const [form, setForm] = useState<AddClientFormData>(emptyForm);

  const {
    data: clients = [],
    isLoading,
    isError: clientsFailed,
    error: clientsError,
    refetch: refetchClients,
  } = useQuery<ClientWithStats[]>({
    queryKey: ["/api/firm/clients"],
  });
  const { can, seesAllClients } = useFirmPermissions();
  const canCreateClient = can(FIRM_UI_PERMISSIONS.createClient);
  const [sortKey, setSortKey] = useState<PortfolioSort>("default");

  const { data: overview } = useQuery<FirmOverview>({
    queryKey: ["/api/firm/overview"],
  });

  const {
    data: bookkeeperDashboard,
    isLoading: bookkeeperLoading,
    isError: bookkeeperError,
    refetch: refetchBookkeeper,
  } = useQuery<BookkeeperDashboard>({
    queryKey: ["/api/firm/bookkeeper-dashboard"],
  });
  const attentionCount = attentionClientCount(bookkeeperDashboard?.summary);
  const hasBookkeeperCounts =
    Boolean(bookkeeperDashboard) && !bookkeeperLoading && !bookkeeperError;

  const bookkeeperByClientId = useMemo(() => {
    return new Map(
      (bookkeeperDashboard?.clients ?? []).map((client) => [client.companyId, client])
    );
  }, [bookkeeperDashboard]);

  const createMutation = useMutation({
    mutationFn: (data: AddClientFormData) => apiRequest("POST", "/api/firm/clients", data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/firm/clients"] });
      queryClient.invalidateQueries({ queryKey: ["/api/firm/overview"] });
      queryClient.invalidateQueries({ queryKey: ["/api/firm/bookkeeper-dashboard"] });
      queryClient.invalidateQueries({ queryKey: ["/api/companies"] });
      toast({ title: t["clientPortfolio.clientCreatedSuccessfully"] });
      setAddOpen(false);
      setAdditionalDetailsOpen(false);
      setForm(emptyForm);
    },
    onError: (e: any) => {
      toast({
        variant: "destructive",
        title: translateNow("toasts.failedToCreateClient"),
        description: e?.message,
      });
    },
  });

  const switchMutation = useMutation({
    mutationFn: (companyId: string) => apiRequest("POST", `/api/firm/clients/${companyId}/switch`),
    onSuccess: async (_, companyId) => {
      // Commit the switch (cache reset) before navigating: the shell must see the client first.
      await setActiveClientCompany(companyId);
      // Force a refetch of /api/companies so the active company is in cache.
      queryClient.invalidateQueries({ queryKey: ["/api/companies"] });
      navigate("/dashboard");
    },
    onError: (e: any) => {
      toast({
        variant: "destructive",
        title: translateNow("toasts.couldNotOpenClientBooks"),
        description: e?.message,
      });
    },
  });

  function showImportError(description: string) {
    toast({ variant: "destructive", title: t["firmOps.importFailedTitle"], description });
  }

  const importMutation = useMutation({
    mutationFn: async (file: File) => {
      const buffer = await file.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      // Build base64 in chunks to avoid call-stack overflow on bigger files.
      let binary = "";
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)) as any);
      }
      const fileData = btoa(binary);
      return apiRequest("POST", "/api/firm/clients/import", {
        fileData,
        fileName: file.name,
      }) as Promise<ClientImportResult>;
    },
    onSuccess: (result) => {
      setImportResult(result);
      queryClient.invalidateQueries({ queryKey: ["/api/firm/clients"] });
      queryClient.invalidateQueries({ queryKey: ["/api/firm/overview"] });
      queryClient.invalidateQueries({ queryKey: ["/api/firm/bookkeeper-dashboard"] });
      queryClient.invalidateQueries({ queryKey: ["/api/companies"] });
      toast({
        title: formatMessage(translateNow("toasts.importedClients"), {
          count: result.created.length,
        }),
        description:
          result.errors.length > 0
            ? formatMessage(translateNow("toasts.errorsSeeDetails"), {
                count: result.errors.length,
              })
            : undefined,
      });
    },
    onError: async (error) => {
      // The per-code error copy lives in the serverErrors catalog: load it only when an import fails.
      await ensureServerErrorCopy();
      const body = error instanceof ApiError ? error.body : undefined;
      const key = typeof body?.code === "string" ? importFailureCopy.get(body.code) : undefined;
      showImportError(
        key ? t[key] : (localizeApiError(body) ?? t["firmOps.importFailedDescription"])
      );
    },
  });

  const filtered = useMemo(() => {
    return clients.filter((c) => {
      const ops = bookkeeperByClientId.get(c.id);
      // Arabic-aware: alef/hamza/yeh/teh-marbuta variants and the "ال" prefix fold together.
      const matchesSearch = matchesSearchText(
        search,
        c.name,
        c.legalName,
        c.legalNameAr,
        c.trnVatNumber,
        c.contactEmail
      );
      if (!matchesSearch) return false;

      switch (quickFilter) {
        case "critical":
          return ops?.priority === "critical";
        case "attention":
          return ops ? ops.priority === "attention" || ops.priority === "critical" : false;
        case "vat-due":
          return ops
            ? hasClientService(ops, "vat") &&
                ops.vat.status !== "filed" &&
                ops.vat.daysTilDue !== null &&
                ops.vat.daysTilDue <= 28
            : false;
        case "vat-group-1":
        case "vat-group-2":
        case "vat-group-3": {
          const groupFilter = vatGroupFilterByQuickFilter.get(quickFilter);
          if (!groupFilter) return true;
          return ops
            ? hasClientService(ops, "vat") && ops.vat.cohortKey === groupFilter.cohortKey
            : hasClientService(c, "vat") && c.vatPeriodStartMonth === groupFilter.periodStartMonth;
        }
        case "close-blocked":
          return ops
            ? hasClientService(ops, "bookkeeping") && ops.bookkeeping.status !== "on_track"
            : false;
        case "unassigned":
          return ops ? ops.assignedStaff.length === 0 : c.assignedStaff.length === 0;
        case "no-docs":
          return c.invoiceCount === 0 && !c.lastReceiptDate;
        case "all":
        default:
          return true;
      }
    });
  }, [bookkeeperByClientId, clients, search, quickFilter]);

  const sorted = useMemo(() => {
    if (sortKey === "default") return filtered;
    const rows = [...filtered];
    const deadline = (c: ClientWithStats) =>
      bookkeeperByClientId.get(c.id)?.vat.daysTilDue ?? 99999;
    const health = (c: ClientWithStats) =>
      PRIORITY_RANK[bookkeeperByClientId.get(c.id)?.priority ?? "on_track"];
    rows.sort((a, b) => {
      if (sortKey === "name") return a.name.localeCompare(b.name);
      if (sortKey === "deadline") return deadline(a) - deadline(b) || a.name.localeCompare(b.name);
      return health(b) - health(a) || a.name.localeCompare(b.name);
    });
    return rows;
  }, [filtered, sortKey, bookkeeperByClientId]);

  // Page resets to 1 whenever the search, filter or sort changes (derived, no effect).
  const resetKey = `${search}|${quickFilter}|${sortKey}`;
  const [pageState, setPageState] = useState({ page: 1, key: resetKey });
  const page = pageState.key === resetKey ? pageState.page : 1;
  const setPage = (next: number) => setPageState({ page: next, key: resetKey });
  const pageCount = Math.max(1, Math.ceil(sorted.length / PAGE_SIZE));
  const currentPage = Math.min(page, pageCount);
  const pageStart = (currentPage - 1) * PAGE_SIZE;
  const paged = sorted.slice(pageStart, pageStart + PAGE_SIZE);

  const formatVatGroupLabel = (group: (typeof VAT_GROUP_FILTERS)[number]) =>
    formatMessage(t["clientPortfolio.vatGroupWithMonths"], {
      group: group.groupNumber,
      months: group.closeMonths.map((m) => monthName(m, locale, "short")).join(" / "),
    });

  const activeVatGroup = vatGroupFilterByQuickFilter.get(quickFilter);
  const activeMoreFilterLabel =
    quickFilter === "critical"
      ? t["pages.critical"]
      : quickFilter === "close-blocked"
        ? t["pages.closeBlocked"]
        : quickFilter === "no-docs"
          ? t["pages.missingDocuments"]
          : activeVatGroup
            ? formatVatGroupLabel(activeVatGroup)
            : null;

  const handleOpenBooks = (id: string) => {
    switchMutation.mutate(id);
  };

  const handleViewProfile = (id: string) => {
    navigate(`/firm/clients/${id}`);
  };

  // The bookkeeper figures drive the attention and VAT-due filters: while they load or fail,
  // the list must not read as "no clients match" or fall back to another definition.
  const bookkeeperFilterActive = quickFilter === "attention" || quickFilter === "vat-due";

  if (isLoading || (bookkeeperFilterActive && bookkeeperLoading)) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="text-muted-foreground">
          <T k="pages.loadingClientPortfolio" />
        </div>
      </div>
    );
  }

  // A failed load is not an empty firm: never fall through to "No clients yet".
  if (clientsFailed || (bookkeeperFilterActive && bookkeeperError)) {
    const retryBookkeeper = !clientsFailed;
    return (
      <div className="space-y-6">
        <PageHeader eyebrow="Firm" title={<T k="pages.clientPortfolio" />} />
        <LoadErrorState
          error={retryBookkeeper ? undefined : clientsError}
          onRetry={() => void (retryBookkeeper ? refetchBookkeeper() : refetchClients())}
          title={t["firm.portfolioLoadErrorTitle"]}
          description={t["firm.portfolioLoadErrorBody"]}
          testId="portfolio-load-error"
        />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Firm"
        title={<T k="pages.clientPortfolio" />}
        description={formatMessage(
          clients.length === 1 ? t["firm.clientsManagedOne"] : t["firm.clientsManagedMany"],
          { count: clients.length }
        )}
        actions={
          canCreateClient ? (
            <>
              <Button
                variant="outline"
                onClick={() => {
                  setImportResult(null);
                  setImportFile(null);
                  setImportOpen(true);
                }}
              >
                <Upload className="w-4 h-4 me-2" aria-hidden />
                <T k="pages.importClients" />
              </Button>
              <Button onClick={() => setAddOpen(true)} data-testid="button-add-client">
                <Plus className="w-4 h-4 me-2" aria-hidden />
                <T k="pages.addClient" />
              </Button>
            </>
          ) : undefined
        }
      />

      {/* Summary */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <StatCard
          label={<T k="pages.totalClients" />}
          value={overview?.totalClients ?? clients.length}
          testId="card-total-clients"
        />
        <StatCard
          label={t["firm.vatDue30d"]}
          value={overview?.vatDueThisMonth ?? 0}
          testId="card-vat-due"
        />
        <StatCard
          label={<T k="pages.overdueAr" />}
          value={<Money amount={overview?.overdueAr ?? 0} currency="AED" />}
          hint={
            overview && (overview.unknownArCount ?? 0) > 0
              ? formatMessage(t["firmAr.partialNote"], { count: overview.unknownArCount ?? 0 })
              : undefined
          }
          testId="card-overdue-ar"
        />
        <button
          type="button"
          onClick={() => setQuickFilter("attention")}
          aria-pressed={quickFilter === "attention"}
          aria-busy={bookkeeperLoading || undefined}
          data-testid="card-attention"
          className="block h-full w-full rounded-xl text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
        >
          <StatCard
            label={<T k="pages.needsAttention" />}
            value={bookkeeperError ? "—" : attentionCount}
            hint={bookkeeperError ? t["pages.couldNotLoadFigure"] : undefined}
            loading={bookkeeperLoading}
            className={cn(
              "h-full cursor-pointer hover:border-border-strong hover:shadow-card-hover",
              quickFilter === "attention" && "border-border-strong"
            )}
          />
        </button>
      </div>

      {/* Quick filters */}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant={quickFilter === "all" ? "secondary" : "outline"}
          aria-pressed={quickFilter === "all"}
          onClick={() => setQuickFilter("all")}
        >
          {b("All", "الكل")} ({clients.length})
        </Button>
        <Button
          size="sm"
          variant={quickFilter === "attention" ? "secondary" : "outline"}
          aria-pressed={quickFilter === "attention"}
          onClick={() => setQuickFilter("attention")}
          data-testid="filter-attention"
        >
          <AlertTriangle className="w-3.5 h-3.5 me-1.5" aria-hidden />
          {b("Needs attention", "يحتاج انتباهًا")}
          {hasBookkeeperCounts ? ` (${attentionCount})` : null}
        </Button>
        <Button
          size="sm"
          variant={quickFilter === "vat-due" ? "secondary" : "outline"}
          aria-pressed={quickFilter === "vat-due"}
          onClick={() => setQuickFilter("vat-due")}
          data-testid="filter-vat-due"
        >
          <Calendar className="w-3.5 h-3.5 me-1.5" aria-hidden />
          {b("VAT due soon", "ضريبة قيمة مضافة قريبة الاستحقاق")}
          {hasBookkeeperCounts ? ` (${bookkeeperDashboard?.summary.vatDue28Days ?? 0})` : null}
        </Button>
        <Button
          size="sm"
          variant={quickFilter === "unassigned" ? "secondary" : "outline"}
          aria-pressed={quickFilter === "unassigned"}
          onClick={() => setQuickFilter("unassigned")}
          data-testid="filter-unassigned"
        >
          <UserCheck className="w-3.5 h-3.5 me-1.5" aria-hidden />
          {b("Unassigned", "غير معيّن")} ({bookkeeperDashboard?.workload?.unassignedClients ?? 0})
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              size="sm"
              variant={activeMoreFilterLabel ? "secondary" : "outline"}
              className="max-w-full"
              data-testid="button-more-filters"
            >
              <SlidersHorizontal className="w-3.5 h-3.5 shrink-0" aria-hidden />
              <span className="truncate">
                {activeMoreFilterLabel
                  ? formatMessage(t["clientPortfolio.moreFiltersActive"], {
                      filter: activeMoreFilterLabel,
                    })
                  : t["clientPortfolio.moreFilters"]}
              </span>
              <ChevronDown className="w-3.5 h-3.5 shrink-0 opacity-70" aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-80 max-w-[calc(100vw-2rem)]">
            <DropdownMenuRadioGroup
              value={activeMoreFilterLabel ? quickFilter : ""}
              onValueChange={(value) => setQuickFilter(value as QuickFilter)}
            >
              <DropdownMenuRadioItem value="critical" data-testid="filter-critical">
                <span className="flex w-full items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 min-w-0">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden />
                    <span className="truncate">{t["pages.critical"]}</span>
                  </span>
                  <span className="text-xs text-muted-foreground tabular-nums shrink-0">
                    {bookkeeperDashboard?.summary.critical ?? 0}
                  </span>
                </span>
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="close-blocked" data-testid="filter-close-blocked">
                <span className="flex w-full items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 min-w-0">
                    <TrendingUp className="w-3.5 h-3.5 shrink-0" aria-hidden />
                    <span className="truncate">{t["pages.closeBlocked"]}</span>
                  </span>
                  <span className="text-xs text-muted-foreground tabular-nums shrink-0">
                    {bookkeeperDashboard?.summary.bookkeepingBlocked ?? 0}
                  </span>
                </span>
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="no-docs" data-testid="filter-no-docs">
                <span className="inline-flex items-center gap-1.5 min-w-0">
                  <FolderOpen className="w-3.5 h-3.5 shrink-0" aria-hidden />
                  <span className="truncate">
                    <T k="pages.missingDocuments" />
                  </span>
                </span>
              </DropdownMenuRadioItem>
              <DropdownMenuSeparator />
              <DropdownMenuLabel>{t["clientPortfolio.vatGroupsHeading"]}</DropdownMenuLabel>
              {VAT_GROUP_FILTERS.map((group) => {
                const cohort = bookkeeperDashboard?.vatCohorts?.find(
                  (candidate) => candidate.key === group.cohortKey
                );
                return (
                  <DropdownMenuRadioItem
                    key={group.filter}
                    value={group.filter}
                    data-testid={`filter-${group.filter}`}
                  >
                    <span className="flex w-full items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 min-w-0">
                        <Calendar className="w-3.5 h-3.5 shrink-0" aria-hidden />
                        <span className="truncate">{formatVatGroupLabel(group)}</span>
                      </span>
                      <span className="text-xs text-muted-foreground tabular-nums shrink-0">
                        {cohort?.clientCount ?? 0}
                      </span>
                    </span>
                  </DropdownMenuRadioItem>
                );
              })}
            </DropdownMenuRadioGroup>
            {activeMoreFilterLabel && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onSelect={() => setQuickFilter("all")}
                  data-testid="filter-clear-more"
                >
                  <T k="pages.clearFilter" />
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {/* Search & view toggle */}
      <div className="flex flex-col sm:flex-row sm:items-center gap-3">
        <div className="relative flex-1 sm:max-w-sm">
          <Search className="absolute start-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
          <Input
            placeholder={b("Search by name or TRN...", "ابحث بالاسم أو رقم التسجيل الضريبي...")}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="ps-9"
            data-testid="input-client-search"
          />
        </div>
      </div>

      {/* Empty state */}
      {sorted.length === 0 && (
        <div className="flex flex-col items-center justify-center py-20 text-center">
          <Building2 className="w-12 h-12 text-muted-foreground mb-4" />
          <h3 className="font-semibold text-lg">
            {clients.length > 0
              ? b("No clients match your filters", "لا يوجد عملاء يطابقون عوامل التصفية")
              : !seesAllClients && !canCreateClient
                ? t["firm.noClientsAssigned"]
                : b("No clients yet", "لا يوجد عملاء بعد")}
          </h3>
          <p className="text-muted-foreground mt-1 mb-4">
            {clients.length > 0
              ? t["firm.tryAdjustingFilters"]
              : !seesAllClients && !canCreateClient
                ? t["firm.noClientsAssignedHint"]
                : canCreateClient
                  ? b("Add your first client company to get started.", "أضف أول شركة عميل للبدء.")
                  : ""}
          </p>
          {clients.length === 0 && canCreateClient && (
            <Button onClick={() => setAddOpen(true)}>
              <Plus className="w-4 h-4 me-2" />
              <T k="pages.addFirstClient" />
            </Button>
          )}
        </div>
      )}

      {sorted.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-muted-foreground" data-testid="clients-range">
            {formatMessage(t["firm.showingRange"], {
              from: pageStart + 1,
              to: pageStart + paged.length,
              total: sorted.length,
            })}
          </p>
          <label className="flex items-center gap-2 text-sm">
            <span className="text-muted-foreground">{t["firm.sortBy"]}</span>
            <Select value={sortKey} onValueChange={(v) => setSortKey(v as PortfolioSort)}>
              <SelectTrigger className="w-44 max-md:min-h-11" data-testid="select-client-sort">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="default">{b("Newest first", "الأحدث أولًا")}</SelectItem>
                <SelectItem value="name">{t["firm.sortName"]}</SelectItem>
                <SelectItem value="deadline">{t["firm.sortDeadline"]}</SelectItem>
                <SelectItem value="health">{t["firm.sortHealth"]}</SelectItem>
              </SelectContent>
            </Select>
          </label>
        </div>
      )}

      {/* Clients: cards on phones (primary action always visible), table from md up */}
      {sorted.length > 0 && (
        <ul
          className="space-y-3 md:hidden"
          data-testid="clients-cards"
          aria-label={t["firm.clientsTableRegion"]}
        >
          {paged.map((client) => {
            const ops = bookkeeperByClientId.get(client.id);
            const vatScoped = ops && hasClientService(ops, "vat");
            return (
              <li
                key={client.id}
                className="rounded-lg border bg-card p-3 space-y-3"
                data-testid={`client-card-${client.id}`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <button
                      type="button"
                      onClick={() => handleViewProfile(client.id)}
                      className="font-medium text-start hover:underline line-clamp-2 min-h-11 -my-2 py-2"
                      title={client.name}
                      dir="auto"
                      translate="no"
                    >
                      {client.name}
                    </button>
                    <p className="text-xs text-muted-foreground" dir="auto">
                      {client.trnVatNumber || b("No TRN", "بلا رقم تسجيل ضريبي")}
                    </p>
                  </div>
                  {ops ? (
                    <ClientHealthBadge priority={ops.priority} />
                  ) : (
                    <StatusBadge active={client.invoiceCount > 0 || !!client.lastReceiptDate} />
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <ServiceScopeBadges services={ops?.serviceScope ?? client.serviceScope} compact />
                  {vatScoped && (
                    <span>
                      {fdShort(ops.vat.dueDate)} · {fx(formatDays(ops.vat.daysTilDue))}
                    </span>
                  )}
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs text-muted-foreground truncate">
                    <T k="pages.owner" />:{" "}
                    {ops
                      ? fx(ownerPreview(ops.assignedStaff.map((staff) => staff.name)))
                      : client.assignedStaff.length}
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    className="min-h-11 shrink-0"
                    onClick={() => handleOpenBooks(client.id)}
                    disabled={switchMutation.isPending}
                    data-testid={`button-open-books-${client.id}`}
                  >
                    <BookOpen className="w-3.5 h-3.5 me-1" aria-hidden />
                    {t["firmOps.openBooks"]}
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {sorted.length > 0 && (
        <div className="hidden md:block border rounded-lg overflow-hidden overflow-x-auto">
          <Table data-testid="clients-table" aria-label={t["firm.clientsTableRegion"]}>
            <TableHeader>
              <TableRow>
                <TableHead>
                  <T k="pages.client" />
                </TableHead>
                <TableHead>
                  <T k="pages.services" />
                </TableHead>
                <TableHead>
                  <T k="pages.vatStatus" />
                </TableHead>
                <TableHead>{t["firmOps.colNextDeadline"]}</TableHead>
                <TableHead>{t["firmOps.colHealth"]}</TableHead>
                <TableHead>
                  <T k="pages.owner" />
                </TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {paged.map((client) => {
                const ops = bookkeeperByClientId.get(client.id);
                const vatScoped = ops && hasClientService(ops, "vat");
                return (
                  <TableRow key={client.id} className="hover:bg-muted/50">
                    <TableCell>
                      <button
                        type="button"
                        onClick={() => handleViewProfile(client.id)}
                        className="font-medium text-start hover:underline line-clamp-2"
                        title={client.name}
                        dir="auto"
                        translate="no"
                      >
                        {client.name}
                      </button>
                      <p className="text-xs text-muted-foreground">
                        {client.trnVatNumber || b("No TRN", "بلا رقم تسجيل ضريبي")}
                      </p>
                    </TableCell>
                    <TableCell>
                      <ServiceScopeBadges
                        services={ops?.serviceScope ?? client.serviceScope}
                        compact
                      />
                    </TableCell>
                    <TableCell>
                      {vatScoped ? (
                        <div className="space-y-1">
                          <PriorityBadge priority={ops.vat.status} />
                          <p className="text-xs text-muted-foreground">{fx(ops.vat.cohortLabel)}</p>
                        </div>
                      ) : (
                        <Badge variant="outline">
                          <T k="pages.notScoped" />
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell className="text-sm text-muted-foreground">
                      {vatScoped
                        ? `${fdShort(ops.vat.dueDate)} · ${fx(formatDays(ops.vat.daysTilDue))}`
                        : "—"}
                    </TableCell>
                    <TableCell>
                      {ops ? (
                        <ClientHealthBadge priority={ops.priority} />
                      ) : (
                        <StatusBadge active={client.invoiceCount > 0 || !!client.lastReceiptDate} />
                      )}
                    </TableCell>
                    <TableCell className="text-sm text-muted-foreground">
                      {ops
                        ? fx(ownerPreview(ops.assignedStaff.map((staff) => staff.name)))
                        : client.assignedStaff.length}
                    </TableCell>
                    <TableCell data-numeric>
                      <RowActions
                        menu={
                          <DropdownMenuItem onSelect={() => handleViewProfile(client.id)}>
                            {t["firmOps.openProfile"]}
                          </DropdownMenuItem>
                        }
                      >
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => handleOpenBooks(client.id)}
                          disabled={switchMutation.isPending}
                        >
                          <BookOpen className="w-3.5 h-3.5 me-1" aria-hidden />
                          {t["firmOps.openBooks"]}
                        </Button>
                      </RowActions>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}

      {pageCount > 1 && (
        <nav className="flex items-center justify-between gap-3" aria-label={t["firm.pageOf"]}>
          <Button
            variant="outline"
            size="sm"
            className="max-md:min-h-11"
            disabled={currentPage <= 1}
            onClick={() => setPage(currentPage - 1)}
            data-testid="clients-prev"
          >
            <ChevronLeft className="w-4 h-4 me-1 rtl:rotate-180" aria-hidden />
            {t["firm.previousPage"]}
          </Button>
          <span className="text-sm text-muted-foreground">
            {formatMessage(t["firm.pageOf"], { page: currentPage, pages: pageCount })}
          </span>
          <Button
            variant="outline"
            size="sm"
            className="max-md:min-h-11"
            disabled={currentPage >= pageCount}
            onClick={() => setPage(currentPage + 1)}
            data-testid="clients-next"
          >
            {t["firm.nextPage"]}
            <ChevronRight className="w-4 h-4 ms-1 rtl:rotate-180" aria-hidden />
          </Button>
        </nav>
      )}

      {/* Add Client Dialog */}
      <Dialog
        open={addOpen}
        onOpenChange={(open) => {
          setAddOpen(open);
          if (!open) setAdditionalDetailsOpen(false);
        }}
      >
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              <T k="pages.addNewClient" />
            </DialogTitle>
            <DialogDescription>{t["clientPortfolio.createANewClientCompany"]}</DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 py-2">
            <div className="grid gap-1.5">
              <Label htmlFor="name">{t["firmOps.companyNameRequired"]}</Label>
              <Input
                id="name"
                value={form.name}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                placeholder={t["clientPortfolio.alMajidTradingLlc"]}
              />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <Label htmlFor="emirate">
                  <T k="pages.emirate" />
                </Label>
                <Select
                  value={form.emirate}
                  onValueChange={(v) => setForm((f) => ({ ...f, emirate: v }))}
                >
                  <SelectTrigger id="emirate">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="abu_dhabi">
                      <T k="pages.abuDhabi" />
                    </SelectItem>
                    <SelectItem value="dubai">
                      <T k="pages.dubai" />
                    </SelectItem>
                    <SelectItem value="sharjah">
                      <T k="pages.sharjah" />
                    </SelectItem>
                    <SelectItem value="ajman">
                      <T k="pages.ajman" />
                    </SelectItem>
                    <SelectItem value="umm_al_quwain">
                      <T k="pages.ummAlQuwain" />
                    </SelectItem>
                    <SelectItem value="ras_al_khaimah">
                      <T k="pages.rasAlKhaimah" />
                    </SelectItem>
                    <SelectItem value="fujairah">
                      <T k="pages.fujairah" />
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="trn">{t["firmOps.trnVatNumber"]}</Label>
                <Input
                  id="trn"
                  value={form.trnVatNumber}
                  onChange={(e) => setForm((f) => ({ ...f, trnVatNumber: e.target.value }))}
                  placeholder="100234567890003"
                />
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <Label htmlFor="contactEmail">
                  <T k="pages.email" />
                </Label>
                <Input
                  id="contactEmail"
                  type="email"
                  value={form.contactEmail}
                  onChange={(e) => setForm((f) => ({ ...f, contactEmail: e.target.value }))}
                  placeholder="info@company.ae"
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="contactPhone">
                  <T k="pages.phone" />
                </Label>
                <Input
                  id="contactPhone"
                  value={form.contactPhone}
                  onChange={(e) => setForm((f) => ({ ...f, contactPhone: e.target.value }))}
                  placeholder="+971 4 123 4567"
                />
              </div>
            </div>
            <div className="grid gap-2 rounded-md border bg-muted/20 p-3">
              <div>
                <Label>
                  <T k="pages.nrServicesForThisClient" />
                </Label>
                <p className="text-xs text-muted-foreground mt-1">
                  {t["clientPortfolio.chooseOnlyTheServicesNra"]}
                </p>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {CLIENT_SERVICE_OPTIONS.map((option) => (
                  <label
                    key={option.code}
                    className="flex items-start gap-2 rounded-md border bg-background px-3 py-2 text-sm"
                  >
                    <Checkbox
                      checked={form.serviceScope.includes(option.code)}
                      onCheckedChange={(checked) => {
                        setForm((current) => {
                          const serviceScope = checked
                            ? Array.from(new Set([...current.serviceScope, option.code]))
                            : current.serviceScope.filter((service) => service !== option.code);
                          return {
                            ...current,
                            serviceScope:
                              serviceScope.length > 0 ? serviceScope : current.serviceScope,
                          };
                        });
                      }}
                    />
                    <span>
                      <span className="font-medium block">
                        {t[`firmOps.service_${option.code}_label`]}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {t[`firmOps.service_${option.code}_desc`]}
                      </span>
                    </span>
                  </label>
                ))}
              </div>
            </div>
            <div className="border-t pt-3">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="w-full justify-between px-2 font-medium text-foreground"
                aria-expanded={additionalDetailsOpen}
                aria-controls="add-client-additional-details"
                onClick={() => setAdditionalDetailsOpen((open) => !open)}
                data-testid="button-additional-details"
              >
                <span>{t["clientPortfolio.additionalDetails"]}</span>
                <ChevronDown
                  className={cn(
                    "w-4 h-4 text-muted-foreground transition-transform duration-fast",
                    additionalDetailsOpen && "rotate-180"
                  )}
                  aria-hidden
                />
              </Button>
              <div
                id="add-client-additional-details"
                hidden={!additionalDetailsOpen}
                className={additionalDetailsOpen ? "grid gap-4 pt-3" : undefined}
              >
                {additionalDetailsOpen && (
                  <>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div className="grid gap-1.5">
                        <Label htmlFor="legalStructure">
                          <T k="pages.legalStructure" />
                        </Label>
                        <Select
                          value={form.legalStructure}
                          onValueChange={(v) => setForm((f) => ({ ...f, legalStructure: v }))}
                        >
                          <SelectTrigger id="legalStructure">
                            <SelectValue placeholder={t["clientPortfolio.select"]} />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="LLC">LLC</SelectItem>
                            <SelectItem value="Sole Proprietorship">
                              <T k="pages.soleProprietorship" />
                            </SelectItem>
                            <SelectItem value="Partnership">
                              <T k="pages.partnership" />
                            </SelectItem>
                            <SelectItem value="Corporation">
                              <T k="pages.corporation" />
                            </SelectItem>
                            <SelectItem value="Free Zone">
                              <T k="pages.freeZone" />
                            </SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="grid gap-1.5">
                        <Label htmlFor="vatFrequency">
                          <T k="pages.vatFrequency" />
                        </Label>
                        <Select
                          value={form.vatFilingFrequency}
                          onValueChange={(v) => setForm((f) => ({ ...f, vatFilingFrequency: v }))}
                        >
                          <SelectTrigger id="vatFrequency">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="monthly">
                              <T k="pages.monthly" />
                            </SelectItem>
                            <SelectItem value="quarterly">
                              <T k="pages.quarterly" />
                            </SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div className="grid gap-1.5">
                        <Label htmlFor="vatCloseGroup">
                          <T k="pages.vatCloseGroup" />
                        </Label>
                        <Select
                          value={form.vatPeriodStartMonth}
                          onValueChange={(v) => setForm((f) => ({ ...f, vatPeriodStartMonth: v }))}
                        >
                          <SelectTrigger id="vatCloseGroup">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="auto">
                              <T k="pages.autoFromNrClientGroup" />
                            </SelectItem>
                            {vatCloseGroups(locale).map((group) => (
                              <SelectItem key={group.value} value={group.value}>
                                {group.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="grid gap-1.5">
                        <Label htmlFor="fiscalYearStart">
                          <T k="pages.financialYearStart" />
                        </Label>
                        <Select
                          value={form.fiscalYearStartMonth}
                          onValueChange={(v) => setForm((f) => ({ ...f, fiscalYearStartMonth: v }))}
                        >
                          <SelectTrigger id="fiscalYearStart">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="1">
                              <T k="pages.january" />
                            </SelectItem>
                            <SelectItem value="2">
                              <T k="pages.february" />
                            </SelectItem>
                            <SelectItem value="3">
                              <T k="pages.march" />
                            </SelectItem>
                            <SelectItem value="4">
                              <T k="pages.april" />
                            </SelectItem>
                            <SelectItem value="5">{t["firmOps.monthMay"]}</SelectItem>
                            <SelectItem value="6">{t["firmOps.monthJune"]}</SelectItem>
                            <SelectItem value="7">{t["firmOps.monthJuly"]}</SelectItem>
                            <SelectItem value="8">
                              <T k="pages.august" />
                            </SelectItem>
                            <SelectItem value="9">
                              <T k="pages.september" />
                            </SelectItem>
                            <SelectItem value="10">
                              <T k="pages.october" />
                            </SelectItem>
                            <SelectItem value="11">
                              <T k="pages.november" />
                            </SelectItem>
                            <SelectItem value="12">
                              <T k="pages.december" />
                            </SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    </div>
                    <div className="grid gap-1.5">
                      <Label htmlFor="industry">
                        <T k="pages.industry" />
                      </Label>
                      <Input
                        id="industry"
                        value={form.industry}
                        onChange={(e) => setForm((f) => ({ ...f, industry: e.target.value }))}
                        placeholder={t["clientPortfolio.tradingConstructionRetail"]}
                      />
                    </div>
                    <div className="grid gap-1.5">
                      <Label htmlFor="corporateTaxId">
                        <T k="pages.corporateTaxRegistration" />
                      </Label>
                      <Input
                        id="corporateTaxId"
                        value={form.corporateTaxId}
                        onChange={(e) => setForm((f) => ({ ...f, corporateTaxId: e.target.value }))}
                        placeholder="CT-1002345678"
                      />
                    </div>
                    <div className="grid gap-1.5">
                      <Label htmlFor="businessAddress">
                        <T k="pages.businessAddress" />
                      </Label>
                      <Input
                        id="businessAddress"
                        value={form.businessAddress}
                        onChange={(e) =>
                          setForm((f) => ({ ...f, businessAddress: e.target.value }))
                        }
                        placeholder={t["clientPortfolio.office301BusinessBayDubai"]}
                      />
                    </div>
                  </>
                )}
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                setAddOpen(false);
                setAdditionalDetailsOpen(false);
              }}
            >
              <T k="pages.cancel" />
            </Button>
            <Button
              onClick={() => createMutation.mutate(form)}
              disabled={!form.name.trim() || createMutation.isPending}
              data-testid="button-create-client"
            >
              {createMutation.isPending
                ? t["firmOps.creatingClient"]
                : t["clientPortfolio.createClient"]}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Import Clients Dialog */}
      <Dialog open={importOpen} onOpenChange={setImportOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              <T k="pages.importClients" />
            </DialogTitle>
            <DialogDescription>{t["firmOps.importInstructions"]}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3 py-2">
            <div className="grid gap-1.5">
              <Label htmlFor="import-file">{t["firmOps.importFileLabel"]}</Label>
              <FileDrop
                id="import-file"
                accept={CLIENT_IMPORT_FILE_TYPES.join(",")}
                value={importFile?.name}
                onFiles={([file]) => {
                  setImportResult(null);
                  if (file && !isClientImportFileName(file.name)) {
                    setImportFile(null);
                    showImportError(t["firmOps.importFileTypeError"]);
                    return;
                  }
                  setImportFile(file ?? null);
                }}
                onClear={() => setImportFile(null)}
              />
              <p className="text-xs text-muted-foreground">{t["firmOps.importRowLimit"]}</p>
            </div>
            {importResult && (
              <div className="rounded border p-3 space-y-2">
                <div className="flex justify-between text-sm">
                  <span className="font-medium">
                    <T k="pages.imported" />
                  </span>
                  <span className="text-success">{importResult.created.length}</span>
                </div>
                <div className="flex justify-between text-sm">
                  <span className="font-medium">
                    <T k="pages.errors" />
                  </span>
                  <span className={importResult.errors.length > 0 ? "text-destructive" : ""}>
                    {importResult.errors.length}
                  </span>
                </div>
                {importResult.errors.length > 0 && (
                  <div className="max-h-40 overflow-auto text-xs text-muted-foreground space-y-1">
                    {importResult.errors.slice(0, 20).map((error) => {
                      const field = error.field ? importFieldCopy.get(error.field) : undefined;
                      const reason =
                        error.code === "INVALID_ROW" && field
                          ? formatMessage(t["firmOps.importInvalidField"], { field: t[field] })
                          : t[importRowErrorCopy[error.code] ?? "firmOps.importRowFailed"];
                      return (
                        <div key={error.row}>
                          {formatMessage(t["firmOps.importErrorRow"], { row: error.row })}
                          {error.name && <bdi translate="no"> ({error.name})</bdi>}
                          {" · "}
                          {reason}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setImportOpen(false)}>
              <T k="pages.close" />
            </Button>
            <Button
              onClick={() => importFile && importMutation.mutate(importFile)}
              disabled={!importFile || importMutation.isPending}
              data-testid="button-import-clients"
            >
              <Upload className="w-4 h-4 me-2" aria-hidden />
              {t[importMutation.isPending ? "firmOps.clientImportPending" : "firmOps.clientImport"]}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
