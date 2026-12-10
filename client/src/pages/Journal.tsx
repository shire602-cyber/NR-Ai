import { DatePicker } from "@/components/ui/date-picker";
import { uaeTodayAsLocalDate } from "@/lib/uae-calendar";
import { localizeJournalLineParts, localizeJournalMemoParts } from "@/lib/journal-memo";
import { JournalText } from "@/components/JournalText";
import { T } from "@/components/layout/T";
import {
  FormErrorSummary,
  FormGrid,
  FormSection,
  lineLabelClass,
} from "@/components/ui/form-layout";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useInfiniteQuery, useMutation, useQueries, useQuery } from "@tanstack/react-query";
import { useForm, useFieldArray } from "react-hook-form";
import { Link, useLocation, useSearch } from "wouter";
import { zodResolver } from "@/lib/zod-resolver";
import { z } from "zod";
import { format } from "date-fns";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { PageHeader } from "@/components/ui/page-header";
import { EditorShell } from "@/components/ui/editor-shell";
import { BooksStatusStrip } from "@/components/reports/BooksStatusStrip";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { StatusBadge, type StatusTone } from "@/components/ui/status-badge";
import { EmptyState } from "@/components/ui/empty-state";
import { LoadErrorState } from "@/components/ui/load-error-state";
import { Money, MoneyCell } from "@/components/ui/money";
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { CardListSkeleton } from "@/components/ui/loading-skeletons";
import { useToast } from "@/hooks/use-toast";
import { formatMessage, useTranslation, translateNow } from "@/lib/i18n";
import { useDefaultCompany } from "@/hooks/useDefaultCompany";
import { useCompanyPermission } from "@/hooks/useCompanyPermission";
import { formatDate, formatInteger, formatNumber } from "@/lib/format";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { markCompanyFiguresStale } from "@/lib/company-figures";
import { evidenceSourceHref } from "@/lib/evidenceLinks";
import {
  Plus,
  BookMarked,
  CalendarIcon,
  CheckCircle2,
  XCircle,
  Trash2,
  Edit,
  RotateCcw,
  Lock,
  FileText,
  Send,
  Ban,
  MoreHorizontal,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { isControlAccount } from "@shared/control-accounts";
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
  blankGridLine,
  fromStoredLines,
  gridTotals,
  hasDetails,
  isForeign,
  previewLine,
  toPayloadLine,
  type JournalGridLine,
  type JournalLinePayload,
  type PreviewContext,
} from "@/lib/journal-grid";
import { currencyChoices } from "@/lib/document-currency";
import {
  JournalLineDetails,
  type ContactOption,
  type CostCenterOption,
} from "@/components/journal/JournalLineDetails";
import { UAE_STANDARD_VAT_RATE } from "@shared/vat-classification";
import { ChevronDown as DetailsChevron } from "lucide-react";
import { accountDisplayName, accountNameTranslate } from "@/lib/account-name";
import { parseCalendarDate } from "@/lib/format-date";

/** Integer fils: balance is compared exactly, never with a 0.01 tolerance. */
const toFils = (v: unknown) => Math.round((Number(v) || 0) * 100);

const journalLineSchema = z.object({
  accountId: z.string().guid("forms.errors.accountRequired"),
  debit: z.union([z.coerce.number().min(0), z.literal("")]).default(0),
  credit: z.union([z.coerce.number().min(0), z.literal("")]).default(0),
  // WQ3 (9.4 / 9.16): per-line details (lib/journal-grid.ts).
  description: z.string().max(500).default(""),
  contact: z.string().default(""),
  costCenterId: z.string().default(""),
  vatTreatment: z.enum(["", "standard", "zero_rated", "exempt", "out_of_scope"]).default(""),
  currency: z.string().default(""),
  ctTreatment: z.enum(["", "deductible", "non_deductible", "exempt_income"]).default(""),
  ctDisallowedPct: z.union([z.coerce.number().gt(0).max(100), z.literal("")]).default(""),
});

const journalSchema = z.object({
  companyId: z.string().guid(),
  date: z.date(),
  memo: z.string().optional(),
  lines: z.array(journalLineSchema).min(2, "forms.errors.twoLineItemsRequired"),
});
// The debit = credit rule is checked on the previewed base amounts (foreign lines converted,
// derived VAT legs added: lib/journal-grid.ts gridTotals) and again, exactly, by the ledger.

type JournalFormData = z.infer<typeof journalSchema>;

/** Body of POST /api/companies/:id/journal and PUT /api/journal/:id (strict on the server). */
interface JournalPayload {
  date: string;
  memo: string | null;
  lines: JournalLinePayload[];
  /** A2 (H8): required when a line hits a control account (A/R, A/P, inventory, VAT …). */
  controlAdjustment?: { reason: string };
}

const JOURNAL_PAGE_SIZE = 50;
const JOURNAL_DRAFTS_PAGE_SIZE = 1000;

interface JournalListPage {
  entries: any[];
  nextCursor: string | undefined;
}

async function fetchJournalListPage(
  companyId: string,
  pageSize: number,
  cursor: string | undefined,
  signal?: AbortSignal
): Promise<JournalListPage> {
  const params = new URLSearchParams({ limit: String(pageSize) });
  if (cursor) params.set("cursor", cursor);
  let nextCursor: string | undefined;
  const body = await apiRequest(
    "GET",
    `/api/companies/${companyId}/journal?${params.toString()}`,
    undefined,
    undefined,
    {
      signal,
      onResponseHeaders: (headers) => {
        const raw = headers.get("X-Next-Cursor");
        nextCursor = raw || undefined;
      },
    }
  );
  return {
    entries: Array.isArray(body) ? body : [],
    nextCursor,
  };
}

export default function Journal() {
  const { t, locale } = useTranslation();
  const { toast } = useToast();
  const { company, companyId: selectedCompanyId } = useDefaultCompany();
  const baseCurrency: string =
    (company as { baseCurrency?: string } | undefined)?.baseCurrency || "AED";
  const vatRate = UAE_STANDARD_VAT_RATE;
  const [openDetails, setOpenDetails] = useState<Set<number>>(new Set());
  const { gate } = useCompanyPermission();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingEntry, setEditingEntry] = useState<any>(null);
  const [reverseDate, setReverseDate] = useState("");
  const [reverseReason, setReverseReason] = useState("");
  const [controlReason, setControlReason] = useState("");
  const [expandedRows, setExpandedRows] = useState<Set<string>>(new Set());
  const [rowDialog, setRowDialog] = useState<{ kind: RowDialogKind; id: string } | null>(null);
  const toggleRow = useCallback((id: string) => {
    setExpandedRows((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  // One close path: a controlled dialog's onOpenChange does not fire on a programmatic close.
  const resetReverseFields = useCallback(() => {
    setReverseDate("");
    setReverseReason("");
  }, []);
  const closeRowDialog = useCallback(() => {
    setRowDialog(null);
    resetReverseFields();
  }, [resetReverseFields]);
  const openRowDialog = useCallback(
    (kind: RowDialogKind, id: string) => {
      resetReverseFields();
      setRowDialog({ kind, id });
    },
    [resetReverseFields]
  );
  const onRowDialogOpenChange = (open: boolean) => {
    if (!open) closeRowDialog();
  };

  const { data: accounts } = useQuery<any[]>({
    queryKey: ["/api/companies", selectedCompanyId, "accounts"],
    enabled: !!selectedCompanyId,
  });

  // WQ3 (9.4): contacts, cost centres and rates for the line details (only while editing).
  const { data: customers = [] } = useQuery<ContactOption[]>({
    queryKey: [`/api/companies/${selectedCompanyId}/customer-contacts`],
    enabled: !!selectedCompanyId && dialogOpen,
  });
  const { data: vendors = [] } = useQuery<ContactOption[]>({
    queryKey: ["/api/companies", selectedCompanyId, "vendors"],
    enabled: !!selectedCompanyId && dialogOpen,
  });
  const { data: costCenters = [] } = useQuery<CostCenterOption[]>({
    queryKey: [`/api/companies/${selectedCompanyId}/cost-centers`],
    enabled: !!selectedCompanyId && dialogOpen,
    retry: false,
  });

  // STEP1 F3: the AI-drafts notice (and the legacy /journal-entries?status=draft link) opens the
  // journal filtered to drafts.
  const [, navigateJournal] = useLocation();
  const draftsOnly = new URLSearchParams(useSearch()).get("status") === "draft";
  const pageSize = draftsOnly ? JOURNAL_DRAFTS_PAGE_SIZE : JOURNAL_PAGE_SIZE;

  const {
    data: entryPages,
    isLoading,
    isError,
    isLoadingError,
    isSuccess: entriesLoaded,
    fetchStatus: entriesFetchStatus,
    error: entriesError,
    refetch: refetchEntries,
    hasNextPage,
    isFetching,
    isFetchingNextPage,
    isFetchNextPageError,
    fetchNextPage,
  } = useInfiniteQuery({
    queryKey: ["/api/companies", selectedCompanyId, "journal", "paged", pageSize],
    queryFn: ({ pageParam, signal }) =>
      fetchJournalListPage(selectedCompanyId!, pageSize, pageParam, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    enabled: !!selectedCompanyId,
  });
  const allEntries = useMemo(() => {
    if (!entryPages) return undefined;
    const seen = new Set<string>();
    const out: any[] = [];
    for (const page of entryPages.pages) {
      for (const entry of page.entries) {
        if (entry?.id != null) {
          if (seen.has(entry.id)) continue;
          seen.add(entry.id);
        }
        out.push(entry);
      }
    }
    return out;
  }, [entryPages]);
  const entries = useMemo(
    () =>
      draftsOnly
        ? allEntries?.filter((e) => (e.lifecycleStatus ?? e.status) === "draft")
        : allEntries,
    [allEntries, draftsOnly]
  );

  // A paused query (network or focus) is neither loading nor failed; do not guess the cause.
  const entriesPaused = entriesFetchStatus === "paused";
  const isRefetchingEntries = isFetching && !isFetchingNextPage;
  // Server paging has no status filter: in drafts view drain every remaining page before showing
  // any rows or the drafts empty state.
  const draftsIncomplete = draftsOnly && hasNextPage;
  const draftsLoadingMore =
    draftsIncomplete && !entriesPaused && (isFetching || (!isError && !isFetchNextPageError));
  const draftsBlockingError = draftsIncomplete && (isError || isFetchNextPageError) && !isFetching;

  useEffect(() => {
    if (
      draftsOnly &&
      hasNextPage &&
      !isFetchingNextPage &&
      !isRefetchingEntries &&
      !isFetchNextPageError &&
      !isError &&
      !entriesPaused
    ) {
      void fetchNextPage({ cancelRefetch: false });
    }
  }, [
    draftsOnly,
    hasNextPage,
    isFetchingNextPage,
    isRefetchingEntries,
    isFetchNextPageError,
    isError,
    entriesPaused,
    fetchNextPage,
  ]);

  const form = useForm<JournalFormData>({
    resolver: zodResolver(journalSchema),
    defaultValues: {
      companyId: selectedCompanyId || "",
      date: uaeTodayAsLocalDate(),
      memo: "",
      lines: [blankGridLine(), blankGridLine()],
    },
  });

  // Update form's companyId when selectedCompanyId changes
  useEffect(() => {
    if (selectedCompanyId) {
      form.setValue("companyId", selectedCompanyId);
    }
  }, [selectedCompanyId, form]);

  const { fields, append, remove } = useFieldArray({
    control: form.control,
    name: "lines",
  });

  const createMutation = useMutation({
    mutationFn: (data: JournalPayload) =>
      apiRequest("POST", `/api/companies/${selectedCompanyId}/journal`, data),
    onMutate: () => ({ companyId: selectedCompanyId }),
    onSuccess: (res: { status?: string; approvalStatus?: string | null }, _vars, ctx) => {
      queryClient.invalidateQueries({ queryKey: ["/api/companies", selectedCompanyId, "journal"] });
      if (ctx?.companyId) markCompanyFiguresStale(queryClient, ctx.companyId);
      toast(
        res?.approvalStatus === "pending"
          ? { title: t["journal.sentForApproval"], description: t["journal.sentForApprovalBody"] }
          : { title: res?.status === "posted" ? t["journal.savedPosted"] : t["journal.savedDraft"] }
      );
      setDialogOpen(false);
      setEditingEntry(null);
      form.reset({
        companyId: selectedCompanyId,
        date: uaeTodayAsLocalDate(),
        memo: "",
        lines: [blankGridLine(), blankGridLine()],
      });
    },
    onError: (error: any) => {
      toast({
        variant: "destructive",
        title: translateNow("toasts.failedToPostEntry"),
        description: error?.message || translateNow("toasts.pleaseCheckThatDebitsEqualCredits"),
      });
    },
  });

  const editMutation = useMutation({
    mutationFn: ({ id, data }: { id: string; data: JournalPayload }) =>
      apiRequest("PUT", `/api/journal/${id}`, data),
    onMutate: () => ({ companyId: selectedCompanyId }),
    onSuccess: (_data, _vars, ctx) => {
      queryClient.invalidateQueries({ queryKey: ["/api/companies", selectedCompanyId, "journal"] });
      if (ctx?.companyId) markCompanyFiguresStale(queryClient, ctx.companyId);
      toast({
        title: translateNow("toasts.draftEntryUpdated"),
        description: translateNow("toasts.yourJournalEntryHasBeenUpdated"),
      });
      setDialogOpen(false);
      setEditingEntry(null);
      form.reset({
        companyId: selectedCompanyId,
        date: uaeTodayAsLocalDate(),
        memo: "",
        lines: [blankGridLine(), blankGridLine()],
      });
    },
    onError: (error: any) => {
      toast({
        variant: "destructive",
        title: translateNow("toasts.failedToUpdateEntry"),
        description: error?.message || translateNow("toasts.pleaseCheckThatDebitsEqualCredits"),
      });
    },
  });

  const postMutation = useMutation({
    mutationFn: (id: string) => apiRequest("POST", `/api/journal/${id}/post`, {}),
    onMutate: () => ({ companyId: selectedCompanyId }),
    onSuccess: (res: { code?: string }, _id, ctx) => {
      queryClient.invalidateQueries({ queryKey: ["/api/companies", selectedCompanyId, "journal"] });
      if (ctx?.companyId) markCompanyFiguresStale(queryClient, ctx.companyId);
      toast(
        res?.code === "APPROVAL_REQUIRED"
          ? { title: t["journal.sentForApproval"], description: t["journal.sentForApprovalBody"] }
          : {
              title: t["journal.postedToast"],
              description: t["journal.postedToastBody"],
            }
      );
    },
    onError: (error: any) => {
      toast({
        variant: "destructive",
        title: translateNow("toasts.failedToPostEntry"),
        description: error?.message,
      });
    },
  });

  const reverseMutation = useMutation({
    mutationFn: ({ id, reason, date }: { id: string; reason?: string; date?: string }) =>
      apiRequest("POST", `/api/journal/${id}/reverse`, {
        reason: reason || null,
        date: date || null,
      }),
    onMutate: () => ({ companyId: selectedCompanyId }),
    onSuccess: (data: { reversalNumber?: string }, _vars, ctx) => {
      queryClient.invalidateQueries({ queryKey: ["/api/companies", selectedCompanyId, "journal"] });
      if (ctx?.companyId) markCompanyFiguresStale(queryClient, ctx.companyId);
      setReverseDate("");
      setReverseReason("");
      toast({
        title: t["journal.reversedToast"],
        description: formatMessage(t["journal.reversedToastBody"], {
          number: data?.reversalNumber ?? "",
        }),
      });
    },
    onError: (error: any) => {
      toast({
        variant: "destructive",
        title: t["journal.actionFailed"],
        description: error?.message,
      });
    },
  });

  const voidMutation = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason?: string }) =>
      apiRequest("POST", `/api/journal/${id}/void`, { reason: reason || null }),
    onMutate: () => ({ companyId: selectedCompanyId }),
    onSuccess: (_data, _vars, ctx) => {
      queryClient.invalidateQueries({ queryKey: ["/api/companies", selectedCompanyId, "journal"] });
      if (ctx?.companyId) markCompanyFiguresStale(queryClient, ctx.companyId);
      setReverseReason("");
      toast({ title: t["journal.voidedToast"] });
    },
    onError: (error: any) => {
      toast({
        variant: "destructive",
        title: t["journal.actionFailed"],
        description: error?.message,
      });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => apiRequest("DELETE", `/api/journal/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/companies", selectedCompanyId, "journal"] });
      toast({
        title: translateNow("toasts.draftEntryDeleted"),
        description: translateNow("toasts.theDraftJournalEntryHasBeenDeleted"),
      });
    },
    onError: (error: any) => {
      toast({
        variant: "destructive",
        title: translateNow("toasts.failedToDeleteEntry"),
        description: error?.message,
      });
    },
  });

  const postEntry = postMutation.mutate;
  const handlePostEntry = useCallback(
    (id: string) => {
      postEntry(id);
    },
    [postEntry]
  );

  const resetForm = form.reset;
  const handleEditEntry = useCallback(
    async (entry: any) => {
      try {
        const fullEntry = await apiRequest("GET", `/api/journal/${entry.id}`);
        setEditingEntry(fullEntry);
        resetForm({
          companyId: fullEntry.companyId,
          date: parseCalendarDate(fullEntry.date),
          memo: fullEntry.memo || "",
          // WQ3: the derived VAT legs (systemVat) are re-derived on save, never edited.
          lines: (fullEntry.lines?.length
            ? fromStoredLines(fullEntry.lines, baseCurrency)
            : null) || [blankGridLine(), blankGridLine()],
        });
        setOpenDetails(
          new Set(
            fromStoredLines(fullEntry.lines ?? [], baseCurrency)
              .map((l, i) => (hasDetails(l) ? i : -1))
              .filter((i) => i >= 0)
          )
        );
        setDialogOpen(true);
      } catch (error: any) {
        toast({
          variant: "destructive",
          title: translateNow("toasts.error"),
          description: error?.message || translateNow("toasts.failedToLoadJournalEntryDetails"),
        });
      }
    },
    [baseCurrency, resetForm, toast]
  );

  const onSubmit = (data: JournalFormData) => {
    if (!selectedCompanyId) {
      toast({
        variant: "destructive",
        title: translateNow("toasts.error"),
        description: translateNow("toasts.companyNotFoundPleaseRefreshThePage"),
      });
      return;
    }

    // The server owns companyId (from the URL). Empty lines are dropped: the
    // ledger rejects zero-amount lines instead of storing them.
    const submitData: JournalPayload = {
      date: format(data.date, "yyyy-MM-dd"),
      memo: data.memo || null,
      lines: (data.lines as JournalGridLine[])
        .filter((line) => toFils(line.debit) > 0 || toFils(line.credit) > 0)
        .map((line) => toPayloadLine(line, baseCurrency)),
      ...(touchesControl && controlReason.trim()
        ? { controlAdjustment: { reason: controlReason.trim() } }
        : {}),
    };

    if (editingEntry) {
      editMutation.mutate({ id: editingEntry.id, data: submitData });
    } else {
      createMutation.mutate(submitData);
    }
  };

  // Calculate balance
  const watchLines = form.watch("lines");
  // A2 (H8): control accounts take manual lines only as an adjustment with a reason.
  const touchesControl = (watchLines ?? []).some((l) => {
    const a = accounts?.find((x) => x.id === l.accountId);
    return !!a && isControlAccount(a);
  });
  // WQ3 (9.4): previewed base amounts: foreign lines at the tenant rate, VAT legs added.
  const watchDate = form.watch("date");
  const entryDate = watchDate ? format(watchDate, "yyyy-MM-dd") : "";
  const foreignCurrencies = [
    ...new Set(
      (watchLines ?? [])
        .filter((l) => isForeign(l as JournalGridLine, baseCurrency))
        .map((l) => String(l.currency).toUpperCase())
    ),
  ];
  const rateQueries = useQueries({
    queries: foreignCurrencies.map((c) => ({
      queryKey: [
        `/api/companies/${selectedCompanyId}/exchange-rates/lookup?from=${c}&to=${baseCurrency}&date=${entryDate}`,
      ],
      enabled: !!selectedCompanyId && dialogOpen,
      retry: false,
    })),
  });
  const rates = new Map<string, number | null>(
    foreignCurrencies.map((c, i) => {
      const r = rateQueries[i]?.data as { rate?: number } | undefined;
      return [c, typeof r?.rate === "number" && r.rate > 0 ? r.rate : null];
    })
  );
  const previewCtx: PreviewContext = {
    baseCurrency,
    rateFor: (c) => rates.get(c) ?? null,
    vatRate,
    accountType: (id) => accounts?.find((a) => a.id === id)?.type,
  };
  const totals = gridTotals((watchLines ?? []) as JournalGridLine[], previewCtx);
  const totalDebitFils = totals.debitFils;
  const totalCreditFils = totals.creditFils;
  const totalDebit = totalDebitFils / 100;
  const totalCredit = totalCreditFils / 100;
  // A foreign line with no rate yet cannot be previewed: the server checks that balance.
  const isBalanced = !totals.known || totalDebitFils === totalCreditFils;
  const currencies = currencyChoices(baseCurrency);
  const toggleDetails = (index: number) =>
    setOpenDetails((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });

  // Spec 3.10 (WP-D): a journal entry has a lines table, so it is a full-page editor, not a
  // dialog. Same form, same handlers; Cancel (or Back) returns to the list.
  const closeEditor = () => {
    setOpenDetails(new Set());
    setDialogOpen(false);
    setEditingEntry(null);
    form.reset({
      companyId: selectedCompanyId,
      date: uaeTodayAsLocalDate(),
      memo: "",
      lines: [blankGridLine(), blankGridLine()],
    });
  };

  if (dialogOpen) {
    return (
      <EditorShell
        eyebrow={t["journal.pageEyebrow"]}
        title={editingEntry ? t["forms.journal.editTitle"] : t.newEntry}
        description={editingEntry ? t["forms.journal.editDesc"] : t["forms.journal.newDesc"]}
        testId="dialog-journal-form"
        footer={
          <>
            <Button type="button" variant="outline" onClick={closeEditor}>
              {t.cancel}
            </Button>
            <Button
              type="submit"
              form="journal-entry-form"
              className="sm:min-w-32"
              disabled={!isBalanced || createMutation.isPending || editMutation.isPending}
              data-testid="button-submit-entry"
            >
              {createMutation.isPending || editMutation.isPending ? t["forms.saving"] : t.save}
            </Button>
          </>
        }
      >
        <Form {...form}>
          <form
            id="journal-entry-form"
            onSubmit={form.handleSubmit(onSubmit)}
            noValidate
            className="space-y-6"
          >
            <FormErrorSummary />
            <FormSection
              title={t["forms.section.entry"]}
              description={t["forms.section.entryDesc"]}
            >
              <FormGrid>
                <FormField
                  control={form.control}
                  name="date"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel required>{t.date}</FormLabel>
                      <Popover>
                        <PopoverTrigger asChild>
                          <FormControl>
                            <Button
                              variant="outline"
                              className={cn(
                                "w-full justify-start text-start font-normal",
                                !field.value && "text-muted-foreground"
                              )}
                              data-testid="button-date-picker"
                            >
                              <CalendarIcon className="h-4 w-4" />
                              {field.value ? (
                                formatDate(field.value, locale)
                              ) : (
                                <span>
                                  <T k="pages.pickADate" />
                                </span>
                              )}
                            </Button>
                          </FormControl>
                        </PopoverTrigger>
                        <PopoverContent className="w-auto p-0">
                          <Calendar
                            mode="single"
                            selected={field.value}
                            onSelect={field.onChange}
                            initialFocus
                          />
                        </PopoverContent>
                      </Popover>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="memo"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>{t.memo}</FormLabel>
                      <FormControl>
                        <Input
                          {...field}
                          dir="auto"
                          placeholder={t["forms.journal.memoPlaceholder"]}
                          data-testid="input-memo"
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                {touchesControl && (
                  <div className="space-y-2 sm:col-span-2">
                    <label htmlFor="control-adjustment-reason" className="text-sm font-medium">
                      <T k="journal.controlAdjustmentReason" />
                    </label>
                    <Input
                      id="control-adjustment-reason"
                      dir="auto"
                      value={controlReason}
                      onChange={(e) => setControlReason(e.target.value)}
                      aria-describedby="control-adjustment-hint"
                      data-testid="input-control-adjustment-reason"
                    />
                    <p id="control-adjustment-hint" className="text-xs text-muted-foreground">
                      <T k="journal.controlAdjustmentHint" />
                    </p>
                  </div>
                )}
              </FormGrid>
            </FormSection>

            <FormSection
              title={<T k="pageLabels.journalLines" />}
              description={t["forms.journal.linesDesc"]}
              actions={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => append(blankGridLine())}
                  data-testid="button-add-line"
                >
                  <Plus className="h-4 w-4" />
                  <T k="pages.addLine" />
                </Button>
              }
            >
              <div className="rounded-lg bg-surface-sunken/60">
                <div
                  aria-hidden
                  className="hidden grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_8rem_8rem_4.75rem] gap-3 border-b border-border px-3 py-2 text-caption font-medium text-muted-foreground sm:grid"
                >
                  <span>
                    <T k="consolidation.account" />
                  </span>
                  <span>{t["journal.line.description"]}</span>
                  <span className="text-end">{t.debit}</span>
                  <span className="text-end">{t.credit}</span>
                  <span />
                </div>
                <ol className="divide-y divide-border px-3">
                  {fields.map((field, index) => (
                    <li
                      key={field.id}
                      className="mobile-keep-cols grid grid-cols-2 gap-3 py-3 sm:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_8rem_8rem_4.75rem] sm:items-start"
                    >
                      <FormField
                        control={form.control}
                        name={`lines.${index}.accountId`}
                        render={({ field }) => (
                          <FormItem className="col-span-2 sm:col-span-1">
                            <FormLabel className={cn(lineLabelClass, "sm:sr-only")}>
                              {formatMessage(t["forms.lineN"], { n: index + 1 })} ·{" "}
                              <T k="consolidation.account" />
                            </FormLabel>
                            <Select onValueChange={field.onChange} value={field.value}>
                              <FormControl>
                                <SelectTrigger data-testid={`select-account-${index}`}>
                                  <SelectValue placeholder={t["forms.journal.selectAccount"]} />
                                </SelectTrigger>
                              </FormControl>
                              <SelectContent>
                                {accounts?.map((acc: any) => (
                                  <SelectItem key={acc.id} value={acc.id}>
                                    <span className="me-2 inline-block tabular-nums text-muted-foreground">
                                      {acc.code}
                                    </span>
                                    <span translate={accountNameTranslate(acc)}>
                                      {accountDisplayName(acc, locale)}
                                    </span>
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                      <FormField
                        control={form.control}
                        name={`lines.${index}.description`}
                        render={({ field }) => (
                          <FormItem className="col-span-2 sm:col-span-1">
                            <FormLabel className={cn(lineLabelClass, "sm:sr-only")}>
                              {t["journal.line.description"]}
                            </FormLabel>
                            <FormControl>
                              <Input
                                {...field}
                                value={field.value ?? ""}
                                dir="auto"
                                maxLength={500}
                                placeholder={t["journal.line.descriptionPlaceholder"]}
                                data-testid={`input-line-description-${index}`}
                              />
                            </FormControl>
                          </FormItem>
                        )}
                      />
                      <FormField
                        control={form.control}
                        name={`lines.${index}.debit`}
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel className={cn(lineLabelClass, "sm:sr-only")}>
                              {t.debit}
                            </FormLabel>
                            <FormControl>
                              <Input
                                type="number"
                                step="0.01"
                                placeholder="0.00"
                                className="text-end"
                                name={field.name}
                                ref={field.ref}
                                onBlur={field.onBlur}
                                value={field.value ?? ""}
                                onChange={(e) =>
                                  field.onChange(e.target.value ? parseFloat(e.target.value) : "")
                                }
                                data-testid={`input-debit-${index}`}
                              />
                            </FormControl>
                          </FormItem>
                        )}
                      />
                      <FormField
                        control={form.control}
                        name={`lines.${index}.credit`}
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel className={cn(lineLabelClass, "sm:sr-only")}>
                              {t.credit}
                            </FormLabel>
                            <FormControl>
                              <Input
                                type="number"
                                step="0.01"
                                placeholder="0.00"
                                className="text-end"
                                name={field.name}
                                ref={field.ref}
                                onBlur={field.onBlur}
                                value={field.value ?? ""}
                                onChange={(e) =>
                                  field.onChange(e.target.value ? parseFloat(e.target.value) : "")
                                }
                                data-testid={`input-credit-${index}`}
                              />
                            </FormControl>
                          </FormItem>
                        )}
                      />
                      <div className="col-span-2 flex justify-end gap-1 sm:col-span-1">
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="text-muted-foreground"
                          aria-expanded={openDetails.has(index)}
                          aria-controls={`line-details-panel-${index}`}
                          aria-label={formatMessage(
                            openDetails.has(index)
                              ? t["journal.line.hideDetails"]
                              : t["journal.line.showDetails"],
                            { n: index + 1 }
                          )}
                          onClick={() => toggleDetails(index)}
                          data-testid={`button-line-details-${index}`}
                        >
                          <DetailsChevron
                            className={cn(
                              "h-4 w-4 transition-transform duration-fast",
                              openDetails.has(index) && "rotate-180",
                              hasDetails(watchLines[index] as JournalGridLine) && "text-primary"
                            )}
                            aria-hidden
                          />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="text-muted-foreground hover:text-danger"
                          disabled={fields.length <= 2}
                          aria-label={formatMessage(t["forms.removeLine"], { n: index + 1 })}
                          onClick={() => remove(index)}
                          data-testid={
                            fields.length > 2 ? `button-remove-line-${index}` : undefined
                          }
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      </div>
                      {openDetails.has(index) && watchLines[index] && (
                        <div id={`line-details-panel-${index}`} className="col-span-full">
                          <JournalLineDetails
                            index={index}
                            line={watchLines[index] as JournalGridLine}
                            onChange={(patch) => {
                              for (const [key, value] of Object.entries(patch)) {
                                form.setValue(
                                  `lines.${index}.${key}` as `lines.${number}.description`,
                                  value as string,
                                  { shouldDirty: true }
                                );
                              }
                            }}
                            accountType={
                              accounts?.find((a) => a.id === watchLines[index]?.accountId)?.type
                            }
                            customers={customers}
                            vendors={vendors}
                            costCenters={costCenters}
                            currencies={currencies}
                            baseCurrency={baseCurrency}
                            vatRate={vatRate}
                            preview={previewLine(watchLines[index] as JournalGridLine, previewCtx)}
                          />
                        </div>
                      )}
                    </li>
                  ))}
                </ol>
                {totals.vatFils > 0 && (
                  <div
                    className="flex items-center justify-between gap-3 border-t border-border px-3 py-2 text-small text-muted-foreground"
                    data-testid="journal-vat-added"
                  >
                    <span>{t["journal.vatAddedTotal"]}</span>
                    <Money amount={totals.vatFils / 100} currency={baseCurrency} />
                  </div>
                )}
                <div className="mobile-keep-cols grid grid-cols-2 gap-3 border-t border-border-strong px-3 py-3 text-sm font-semibold sm:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_8rem_8rem_4.75rem]">
                  <span className="col-span-2 text-muted-foreground">
                    {t["forms.preview.total"]}
                  </span>
                  <span className="text-end" data-testid="journal-total-debit">
                    <Money amount={totalDebit} currency={baseCurrency} />
                  </span>
                  <span className="text-end" data-testid="journal-total-credit">
                    <Money amount={totalCredit} currency={baseCurrency} />
                  </span>
                </div>
                {!totals.known && (
                  <p className="px-3 pb-3 text-caption text-muted-foreground">
                    {t["journal.foreignTotalsNote"]}
                  </p>
                )}
              </div>
              <div className="flex items-center justify-end gap-2" aria-live="polite">
                {isBalanced ? (
                  <>
                    <CheckCircle2 className="h-4 w-4 text-success" aria-hidden />
                    <StatusBadge tone="success">{t.balanced}</StatusBadge>
                  </>
                ) : (
                  <>
                    <XCircle className="h-4 w-4 text-danger" aria-hidden />
                    <StatusBadge tone="danger">
                      {t.notBalanced} (
                      {formatNumber(Math.abs(totalDebitFils - totalCreditFils) / 100, locale)})
                    </StatusBadge>
                  </>
                )}
              </div>
            </FormSection>
          </form>
        </Form>
      </EditorShell>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow={t["journal.pageEyebrow"]}
        title={t.journal}
        description={t["journal.pageDescription"]}
        actions={
          <Button
            onClick={() => setDialogOpen(true)}
            data-testid="button-create-entry"
            {...gate("ledger.post")}
          >
            <Plus className="w-4 h-4" />
            {t.newEntry}
          </Button>
        }
      />
      {/* R3 (CTO 23): books-balanced / period-lock status on the ledger. */}
      <BooksStatusStrip companyId={selectedCompanyId} />

      {draftsOnly && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-surface-sunken px-3 py-2 text-small"
          data-testid="journal-drafts-filter"
        >
          <span>{t["journal.draftsFilter"]}</span>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => navigateJournal("/journal", { replace: true })}
            data-testid="button-clear-drafts-filter"
          >
            {t["journal.draftsFilterClear"]}
          </Button>
        </div>
      )}

      {entriesPaused && (
        <p
          role="status"
          className="rounded-lg border bg-surface-sunken px-3 py-2 text-small text-muted-foreground"
          data-testid="journal-paused"
        >
          {t["journal.pausedStatus"]}
        </p>
      )}

      {/* A failed refresh keeps the cached result: say so without replacing the list. */}
      {isError && !isLoadingError && !draftsIncomplete && !entriesPaused && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-surface-sunken px-3 py-2 text-small"
          data-testid="journal-refresh-error"
        >
          <span role="alert" className="text-danger">
            {t["toasts.refreshFailed"]}
          </span>
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              void (isFetchNextPageError
                ? fetchNextPage({ cancelRefetch: false })
                : refetchEntries())
            }
            data-testid="button-retry-journal-refresh"
          >
            {t["firm.retry"]}
          </Button>
        </div>
      )}

      {!selectedCompanyId ? (
        <Card>
          <CardContent
            className="p-6 text-center text-small text-muted-foreground"
            data-testid="journal-waiting-company"
          >
            {t["journal.waitingForCompany"]}
          </CardContent>
        </Card>
      ) : isLoading || draftsLoadingMore ? (
        <CardListSkeleton count={4} />
      ) : (isLoadingError || draftsBlockingError) && !entriesPaused ? (
        <LoadErrorState
          error={entriesError}
          onRetry={() =>
            void (isFetchNextPageError ? fetchNextPage({ cancelRefetch: false }) : refetchEntries())
          }
          testId="journal-load-error"
        />
      ) : !draftsIncomplete && entries && entries.length > 0 ? (
        <div className="space-y-3">
          <Card>
            <CardContent className="p-0">
              <Table density="compact" className="mobile-fit" data-testid="journal-table">
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-10">
                      <span className="sr-only">{t["journal.colLines"]}</span>
                    </TableHead>
                    <TableHead>{t["journal.colEntry"]}</TableHead>
                    <TableHead className="hidden sm:table-cell">{t["journal.colDate"]}</TableHead>
                    <TableHead>{t["journal.colStatus"]}</TableHead>
                    <TableHead data-numeric="" className="hidden sm:table-cell">
                      {t["journal.colAmount"]}
                    </TableHead>
                    <TableHead className="w-24">
                      <span className="sr-only">{t["pages.moreActions"]}</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {(entries as any[]).map((entry) => (
                    <JournalRow
                      key={entry.id}
                      entry={entry}
                      expanded={expandedRows.has(entry.id)}
                      onToggle={toggleRow}
                      onPost={handlePostEntry}
                      postPending={postMutation.isPending}
                      onEdit={handleEditEntry}
                      onAction={openRowDialog}
                    />
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
          {hasNextPage && (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-small text-muted-foreground" data-testid="journal-loaded-count">
                {formatMessage(t["journal.loadedSoFar"], {
                  count: formatInteger(entries.length, locale),
                })}
              </p>
              <Button
                type="button"
                variant="outline"
                onClick={() => void fetchNextPage({ cancelRefetch: false })}
                disabled={isFetchingNextPage || isRefetchingEntries}
                data-testid="button-journal-load-more"
              >
                {isFetchingNextPage ? t["journal.loadingMore"] : t["journal.loadMore"]}
              </Button>
            </div>
          )}
        </div>
      ) : !draftsIncomplete && entriesLoaded && entries?.length === 0 && !entriesPaused ? (
        <Card>
          <CardContent className="p-0">
            <EmptyState
              icon={BookMarked}
              title={draftsOnly ? t["journal.draftsEmptyTitle"] : t["journal.emptyTitle"]}
              description={
                draftsOnly ? t["journal.draftsEmptyDescription"] : t["journal.emptyDescription"]
              }
              action={{
                label: t.newEntry,
                icon: Plus,
                onClick: () => setDialogOpen(true),
                testId: "button-create-first-journal",
              }}
              testId="empty-state-journal"
            />
          </CardContent>
        </Card>
      ) : null}
      <AlertDialog open={rowDialog?.kind === "delete"} onOpenChange={onRowDialogOpenChange}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T k="pageLabels.deleteDraftEntry" />
            </AlertDialogTitle>
            <AlertDialogDescription>{t["screens.deleteDraftEntryBody"]}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              <T k="pages.cancel" />
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() => rowDialog && deleteMutation.mutate(rowDialog.id)}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              <T k="hr.delete" />
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={rowDialog?.kind === "reverse"} onOpenChange={onRowDialogOpenChange}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t["journal.reverseTitle"]}</AlertDialogTitle>
            <AlertDialogDescription>{t["journal.reverseDescription"]}</AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <label className="text-sm font-medium">{t["journal.reversalDate"]}</label>
              <DatePicker
                value={reverseDate}
                onChange={setReverseDate}
                data-testid={`input-reversal-date-${rowDialog?.id}`}
              />
              <p className="text-xs text-muted-foreground">{t["journal.reversalDateHint"]}</p>
            </div>
            <div className="space-y-1">
              <label className="text-sm font-medium">{t["journal.reason"]}</label>
              <Input
                value={reverseReason}
                onChange={(e) => setReverseReason(e.target.value)}
                data-testid={`input-reversal-reason-${rowDialog?.id}`}
              />
            </div>
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>
              <T k="pages.cancel" />
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() =>
                rowDialog &&
                reverseMutation.mutate({
                  id: rowDialog.id,
                  reason: reverseReason,
                  date: reverseDate,
                })
              }
            >
              {t["journal.confirmReverse"]}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={rowDialog?.kind === "void"} onOpenChange={onRowDialogOpenChange}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t["journal.voidTitle"]}</AlertDialogTitle>
            <AlertDialogDescription>{t["journal.voidDescription"]}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              <T k="pages.cancel" />
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() =>
                rowDialog && voidMutation.mutate({ id: rowDialog.id, reason: reverseReason })
              }
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {t["journal.confirmVoid"]}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

type RowDialogKind = "reverse" | "void" | "delete";

/**
 * One journal entry as a compact table row (status, source, amount, a "More" menu) that expands
 * to show its lines. Reverse, void and delete confirmations are owned by the page (one dialog,
 * opened from the menu), so the menu items only report which action was chosen.
 */
const JournalRow = React.memo(function JournalRow({
  entry,
  expanded,
  onToggle,
  onPost,
  postPending,
  onEdit,
  onAction,
}: {
  entry: any;
  expanded: boolean;
  onToggle: (id: string) => void;
  onPost: (id: string) => void;
  postPending: boolean;
  onEdit: (entry: any) => void;
  onAction: (kind: RowDialogKind, id: string) => void;
}) {
  const { t, locale } = useTranslation();
  const { gate } = useCompanyPermission();
  // lifecycleStatus is derived by the API: a reversed or voided
  // original keeps status "posted" (its reversal offsets it).
  const lifecycle: string = entry.lifecycleStatus ?? entry.status;
  const isPosted = lifecycle === "posted";
  const isDraft = lifecycle === "draft";
  const isVoid = lifecycle === "void";
  const isReversalEntry = entry.entryKind === "reversal";
  const canReverse = isPosted && !isReversalEntry;
  const lines: any[] = entry.lines ?? [];
  const debit = lines.reduce((sum, l) => sum + Number(l.debit || 0), 0);
  const credit = lines.reduce((sum, l) => sum + Number(l.credit || 0), 0);
  const balanced = Math.round(debit * 100) === Math.round(credit * 100);

  const getStatusBadge = () => {
    if (lifecycle === "reversed" || lifecycle === "voided") {
      return (
        <StatusBadge tone="danger">
          <RotateCcw className="w-3 h-3 me-1" />
          {lifecycle === "voided" ? t["journal.statusVoided"] : t["journal.statusReversed"]}
        </StatusBadge>
      );
    }
    if (isDraft && entry.approvalStatus === "pending") {
      return (
        <StatusBadge tone="warning">
          <FileText className="w-3 h-3 me-1" />
          {t["journal.statusPendingApproval"]}
        </StatusBadge>
      );
    }
    if (isPosted) {
      return (
        <StatusBadge tone="success">
          <Lock className="w-3 h-3 me-1" />
          <T k="hr.status.posted" />
        </StatusBadge>
      );
    } else if (isVoid) {
      return (
        <StatusBadge tone="danger">
          <XCircle className="w-3 h-3 me-1" />
          {t["components.statusVoid"]}
        </StatusBadge>
      );
    }
    return (
      <StatusBadge tone="warning">
        <FileText className="w-3 h-3 me-1" />
        <T k="banking.statement.draft" />
      </StatusBadge>
    );
  };

  const getSourceBadge = () => {
    if (!entry.source || entry.source === "manual") return null;
    const sources: Record<string, { label: string; tone: StatusTone }> = {
      invoice: { label: t["screens.sourceInvoice"], tone: "neutral" },
      receipt: { label: t["screens.sourceReceipt"], tone: "neutral" },
      payment: { label: t["screens.sourcePayment"], tone: "neutral" },
      reversal: { label: t["journal.sourceReversal"], tone: "neutral" },
      journal_template: { label: t["journal.sourceTemplate"], tone: "neutral" },
    };
    const source = sources[entry.source];
    if (!source) return null;
    return <StatusBadge tone={source.tone}>{source.label}</StatusBadge>;
  };
  const sourceProofHref =
    entry.source && entry.source !== "manual" && entry.sourceId
      ? evidenceSourceHref(entry.source, entry.sourceId)
      : evidenceSourceHref("journal_entry", entry.id, "evidence-audit-trail");

  return (
    <>
      <TableRow
        className={cn(isVoid && "opacity-60")}
        data-testid={`journal-row-${entry.id}`}
        data-state={expanded ? "open" : "closed"}
      >
        <TableCell className="w-10">
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground hover:text-foreground"
            aria-expanded={expanded}
            aria-label={expanded ? t["journal.hideLines"] : t["journal.showLines"]}
            title={expanded ? t["journal.hideLines"] : t["journal.showLines"]}
            onClick={() => onToggle(entry.id)}
            data-testid={`button-expand-journal-${entry.id}`}
          >
            <DetailsChevron
              aria-hidden
              className={cn("transition-transform", expanded && "rotate-180")}
            />
          </Button>
        </TableCell>
        <TableCell data-truncate="" className="max-w-none">
          <div className="flex items-center gap-x-2 text-caption text-muted-foreground">
            {entry.entryNumber && (
              <Link
                href={`/journal/${entry.id}`}
                dir="ltr"
                className="whitespace-nowrap font-medium tabular-nums text-foreground [unicode-bidi:isolate] hover:underline max-md:inline-flex max-md:min-h-11 max-md:items-center"
              >
                {entry.entryNumber}
              </Link>
            )}
            <span className="whitespace-nowrap sm:hidden">{formatDate(entry.date, locale)}</span>
          </div>
          {entry.memo && (
            <div dir="auto" className="truncate text-sm font-medium text-foreground">
              <JournalText parts={localizeJournalMemoParts(t, entry.memo, locale, entry)} />
            </div>
          )}
          {entry.reversedByEntry && (
            <div
              className="text-xs text-muted-foreground"
              data-testid={`text-reversed-by-${entry.id}`}
            >
              <Link
                href={`/journal/${entry.reversedByEntry.id}`}
                className="max-md:inline-flex max-md:min-h-11 max-md:items-center"
              >
                {formatMessage(
                  lifecycle === "voided" ? t["journal.voidedBy"] : t["journal.reversedBy"],
                  { number: entry.reversedByEntry.entryNumber }
                )}
              </Link>
            </div>
          )}
          {entry.reversalOfEntry && (
            <div
              className="text-xs text-muted-foreground"
              data-testid={`text-reversal-of-${entry.id}`}
            >
              <Link
                href={`/journal/${entry.reversalOfEntry.id}`}
                className="max-md:inline-flex max-md:min-h-11 max-md:items-center"
              >
                {formatMessage(t["journal.reversalOf"], {
                  number: entry.reversalOfEntry.entryNumber,
                })}
              </Link>
            </div>
          )}
        </TableCell>
        <TableCell className="hidden whitespace-nowrap sm:table-cell">
          {formatDate(entry.date, locale)}
        </TableCell>
        <TableCell>
          <div className="flex flex-wrap items-center gap-1.5">
            {getStatusBadge()}
            {getSourceBadge()}
            {!balanced && (
              <span
                className="inline-flex items-center gap-1 text-caption font-medium text-danger"
                data-testid={`journal-unbalanced-${entry.id}`}
              >
                <XCircle className="h-3.5 w-3.5" aria-hidden />
                {t["screens.notBalanced"]}
              </span>
            )}
          </div>
        </TableCell>
        <MoneyCell amount={debit} showCurrency={false} className="hidden sm:table-cell" />
        <TableCell>
          <div className="flex items-center justify-end gap-1">
            {isDraft && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => onPost(entry.id)}
                disabled={postPending}
                data-testid={`button-post-journal-${entry.id}`}
                {...gate("ledger.post")}
              >
                <Send aria-hidden />
                {t["screens.post"]}
              </Button>
            )}
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="text-muted-foreground hover:text-foreground"
                  aria-label={t["pages.moreActions"]}
                  title={t["pages.moreActions"]}
                  data-testid={`button-more-journal-${entry.id}`}
                >
                  <MoreHorizontal aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem asChild data-testid={`button-proof-journal-${entry.id}`}>
                  <Link href={sourceProofHref}>
                    <FileText aria-hidden />
                    {t["reportCenter.proof"]}
                  </Link>
                </DropdownMenuItem>
                {isDraft && (
                  <>
                    {/* T-764: a system-generated draft can be posted or discarded, not edited. */}
                    {(entry.source === "manual" || entry.source === "journal_template") && (
                      <DropdownMenuItem
                        onSelect={() => onEdit(entry)}
                        data-testid={`button-edit-journal-${entry.id}`}
                        {...gate("ledger.post")}
                      >
                        <Edit aria-hidden />
                        {t.edit}
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuItem
                      onSelect={() => onAction("delete", entry.id)}
                      className="text-destructive focus:text-destructive"
                      data-testid={`button-delete-journal-${entry.id}`}
                      {...gate("ledger.post")}
                    >
                      <Trash2 aria-hidden />
                      {t.delete}
                    </DropdownMenuItem>
                  </>
                )}
                {canReverse && (
                  <>
                    <DropdownMenuItem
                      onSelect={() => onAction("reverse", entry.id)}
                      data-testid={`button-reverse-journal-${entry.id}`}
                      {...gate("ledger.post")}
                    >
                      <RotateCcw aria-hidden />
                      {t["journal.reverse"]}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onSelect={() => onAction("void", entry.id)}
                      className="text-destructive focus:text-destructive"
                      data-testid={`button-void-journal-${entry.id}`}
                      {...gate("ledger.post")}
                    >
                      <Ban aria-hidden />
                      {t["journal.void"]}
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </TableCell>
      </TableRow>
      {expanded && (
        <TableRow data-testid={`journal-lines-${entry.id}`}>
          <TableCell colSpan={6} className="p-0">
            <JournalLinesTable lines={lines} entry={entry} />
          </TableCell>
        </TableRow>
      )}
    </>
  );
});

/**
 * Journal voucher lines (D3a): a compact table with account code + name, debit and credit
 * columns, and a totals row that states whether the entry balances (trust cue).
 */
function JournalLinesTable({
  lines,
  entry,
}: {
  lines: Array<{
    debit: number | string;
    credit: number | string;
    description?: string | null;
    lineKey?: string | null;
    lineParams?: Record<string, string> | null;
    account?: {
      code?: string;
      nameEn?: string;
      nameAr?: string | null;
      isSystemAccount?: boolean | null;
    } | null;
  }>;
  entry?: {
    memo?: string | null;
    memoKey?: string | null;
    memoParams?: Record<string, string> | null;
  };
}) {
  const { t, locale } = useTranslation();
  const debit = lines.reduce((sum, l) => sum + Number(l.debit || 0), 0);
  const credit = lines.reduce((sum, l) => sum + Number(l.credit || 0), 0);
  const balanced = Math.round(debit * 100) === Math.round(credit * 100);
  return (
    <div className="overflow-hidden border-t border-border bg-muted/20">
      <Table density="compact" className="mobile-fit table-fixed">
        <TableHeader>
          <TableRow>
            <TableHead>{t["screens.account"]}</TableHead>
            <TableHead data-numeric="" className="w-[5.75rem] sm:w-32">
              {t["screens.debit"]}
            </TableHead>
            <TableHead data-numeric="" className="w-[5.75rem] sm:w-32">
              {t["screens.credit"]}
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {lines.map((line, idx) => (
            <TableRow key={idx}>
              <TableCell data-truncate="" className="max-w-none">
                <span
                  dir="ltr"
                  className="me-2 inline-block tabular-nums text-muted-foreground [unicode-bidi:isolate]"
                >
                  {line.account?.code}
                </span>
                <span
                  dir="auto"
                  translate={accountNameTranslate(line.account)}
                  className="[unicode-bidi:isolate]"
                >
                  {accountDisplayName(line.account, locale)}
                </span>
                {line.description ? (
                  <span
                    dir="auto"
                    className="block truncate text-caption text-muted-foreground [unicode-bidi:isolate]"
                  >
                    <JournalText parts={localizeJournalLineParts(t, locale, line, entry)} />
                  </span>
                ) : null}
              </TableCell>
              <TableCell data-numeric="">
                {Number(line.debit) > 0 ? (
                  <Money amount={Number(line.debit)} showCurrency={false} />
                ) : (
                  <span className="text-muted-foreground">—</span>
                )}
              </TableCell>
              <TableCell data-numeric="">
                {Number(line.credit) > 0 ? (
                  <Money amount={Number(line.credit)} showCurrency={false} />
                ) : (
                  <span className="text-muted-foreground">—</span>
                )}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
        <TableFooter>
          <TableRow>
            <TableCell>
              {!balanced && (
                <span className="inline-flex items-center gap-1.5 text-caption font-medium text-danger">
                  <XCircle className="h-3.5 w-3.5" aria-hidden />
                  {t["screens.notBalanced"]}
                </span>
              )}
            </TableCell>
            <MoneyCell amount={debit} showCurrency={false} />
            <MoneyCell amount={credit} showCurrency={false} />
          </TableRow>
        </TableFooter>
      </Table>
    </div>
  );
}
