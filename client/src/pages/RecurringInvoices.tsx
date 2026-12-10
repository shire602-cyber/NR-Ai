import { T } from "@/components/layout/T";
import {
  FormErrorSummary,
  FormGrid,
  FormSection,
  FormTotals,
  LineAmount,
  LineItem,
  LineItemList,
  lineLabelClass,
} from "@/components/ui/form-layout";
import { EditorShell } from "@/components/ui/editor-shell";
import { PageSkeleton } from "@/components/PageSkeleton";
import { useEditorRoute } from "@/hooks/useEditorRoute";
import { useEffect, useRef, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useForm, useFieldArray } from "react-hook-form";
import { editNextRunDate } from "@/lib/recurring-schedule";
import { uaeTodayAsLocalDate } from "@/lib/uae-calendar";
import { zodResolver } from "@/lib/zod-resolver";
import { z } from "zod";
import { format } from "date-fns";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
  FormDescription,
} from "@/components/ui/form";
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
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { StatusBadge } from "@/components/ui/badge";
import { STATUS_NAMESPACES, statusBadgeText } from "@/components/ui/status-meta";
import { ListQueryTable } from "@/components/ui/list-query-table";
import { MoneyCell, Money } from "@/components/ui/money";
import { PageHeader } from "@/components/ui/page-header";
import { RowActions, RowActionButton } from "@/components/ui/row-actions";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { useToast } from "@/hooks/use-toast";
import { useTranslation, formatMessage, translateNow } from "@/lib/i18n";
import { isolateLtrText } from "@/lib/format-bidi";
import { useDefaultCompany } from "@/hooks/useDefaultCompany";
import { useCompanyPermission } from "@/hooks/useCompanyPermission";
import { formatDate } from "@/lib/format";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { Plus, CalendarIcon, Trash2, Edit, Pause, Play, CalendarDays, Search } from "lucide-react";
import type { RecurringInvoice } from "@shared/schema";
import { cn } from "@/lib/utils";
import { parseCalendarDate } from "@/lib/format-date";
import { matchesRecurringSearch } from "@/lib/recurring-search";

const lineItemSchema = z.object({
  description: z.string().min(1, "forms.errors.descriptionRequired"),
  quantity: z.coerce.number().min(0.01, "forms.errors.quantityPositive"),
  unitPrice: z.coerce.number().min(0, "forms.errors.pricePositive"),
  vatRate: z.coerce.number().default(0.05),
  // WQ1: a line seeded from an invoice keeps its VAT treatment (exempt, out of scope, ...).
  vatSupplyType: z.string().optional(),
});

const recurringInvoiceSchema = z.object({
  // WQ1 (7.13): a schedule made from an invoice keeps its contact, place of supply and terms.
  contactId: z.string().optional(),
  placeOfSupplyEmirate: z.string().optional(),
  paymentTerms: z.string().optional(),
  customerName: z.string().min(1, "forms.errors.customerNameRequired"),
  customerTrn: z.string().optional(),
  currency: z.string().default("AED"),
  frequency: z.enum(["weekly", "monthly", "quarterly", "yearly"]),
  startDate: z.date(),
  endDate: z.date().optional().nullable(),
  lines: z.array(lineItemSchema).min(1, "forms.errors.lineItemRequired"),
  // R03-23: draft vs auto-issue, optional auto-send through the email provider.
  autoIssue: z.boolean().default(true),
  autoSend: z.boolean().default(false),
  sendToEmail: z.string().email().optional().or(z.literal("")),
});

type RecurringInvoiceFormData = z.infer<typeof recurringInvoiceSchema>;

const FREQUENCIES = ["weekly", "monthly", "quarterly", "yearly"] as const;

/** The line payload: an explicit supply type wins; otherwise 5% is standard, 0% zero-rated. */
function linePayload(l: RecurringInvoiceFormData["lines"][number]) {
  const vat = Number(l.vatRate) > 0 ? 0.05 : 0;
  const supply =
    l.vatSupplyType && vat > 0 === (l.vatSupplyType === "standard_rated")
      ? l.vatSupplyType
      : vat > 0
        ? "standard_rated"
        : "zero_rated";
  return {
    description: l.description,
    quantity: Number(l.quantity),
    unitPrice: Math.round(Number(l.unitPrice) * 100) / 100,
    vatRate: vat,
    vatSupplyType: supply,
  };
}

/** Fields a schedule made from an invoice carries over (sent only when set). */
function seededHeader(data: RecurringInvoiceFormData) {
  return {
    ...(data.contactId ? { contactId: data.contactId } : {}),
    ...(data.placeOfSupplyEmirate ? { placeOfSupplyEmirate: data.placeOfSupplyEmirate } : {}),
    ...(data.paymentTerms ? { paymentTerms: data.paymentTerms } : {}),
  };
}

export default function RecurringInvoices() {
  const { t, locale } = useTranslation();
  // Same namespaces StatusBadge loads, so the search label is the exact badge text.
  const { t: badgeT } = useTranslation(STATUS_NAMESPACES);
  const { toast } = useToast();
  const { companyId: selectedCompanyId, company } = useDefaultCompany();
  // T-2015: a new template defaults to the company base currency, not a literal AED.
  const baseCurrency: string = company?.baseCurrency || "AED";
  // A template is issued unattended as the owner: every mutation needs ledger.post (server-enforced).
  const { can, gate } = useCompanyPermission();
  const canPostTemplates = can("ledger.post");
  const { routed, editor, toNew, toEdit, toList } = useEditorRoute("/recurring-invoices");
  const currentEditorRef = useRef(editor);
  const prevEditorRef = useRef<string | undefined>(editor);
  const loadedEditorRef = useRef<string | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingItem, setEditingItem] = useState<RecurringInvoice | null>(null);
  const [itemToDelete, setItemToDelete] = useState<string | null>(null);
  /** WQ1: the invoice number this new schedule was made from (shown in the header). */
  const [seededFrom, setSeededFrom] = useState<string | null>(null);
  /** True once the form was seeded from an invoice (even one with no number). */
  const [seeded, setSeeded] = useState(false);
  const [searchTerm, setSearchTerm] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);

  const recurringQuery = useQuery<RecurringInvoice[]>({
    queryKey: ["/api/companies", selectedCompanyId, "recurring-invoices"],
    enabled: !!selectedCompanyId,
  });
  const { data: recurringInvoices, isLoading } = recurringQuery;

  const { data: contacts = [] } = useQuery<
    Array<{ id: string; name: string; trnNumber?: string | null; email?: string | null }>
  >({
    queryKey: ["/api/companies", selectedCompanyId, "customer-contacts"],
    enabled: !!selectedCompanyId,
  });

  const form = useForm<RecurringInvoiceFormData>({
    resolver: zodResolver(recurringInvoiceSchema),
    defaultValues: {
      contactId: "",
      customerName: "",
      customerTrn: "",
      currency: baseCurrency,
      frequency: "monthly",
      startDate: uaeTodayAsLocalDate(),
      endDate: null,
      lines: [{ description: "", quantity: 1, unitPrice: 0, vatRate: 0.05 }],
      autoIssue: true,
      autoSend: false,
      sendToEmail: "",
    },
  });

  const { fields, append, remove } = useFieldArray({
    control: form.control,
    name: "lines",
  });
  // The company arrives after first render: until the user picks a currency, follow its base currency.
  useEffect(() => {
    if (editingItem || seeded || form.formState.dirtyFields.currency) return;
    form.setValue("currency", baseCurrency);
  }, [baseCurrency, editingItem, seeded, form]);
  const watchedLines = form.watch("lines");
  const watchedCurrency = form.watch("currency");

  const createMutation = useMutation({
    mutationFn: async ({
      data,
    }: {
      data: RecurringInvoiceFormData;
      startedEditor: string | undefined;
    }) => {
      return await apiRequest("POST", `/api/companies/${selectedCompanyId}/recurring-invoices`, {
        ...seededHeader(data),
        customerName: data.customerName,
        customerTrn: data.customerTrn || null,
        currency: data.currency,
        frequency: data.frequency,
        startDate: format(data.startDate, "yyyy-MM-dd"),
        endDate: data.endDate ? format(data.endDate, "yyyy-MM-dd") : null,
        lines: data.lines.map(linePayload),
        autoIssue: data.autoIssue,
        autoSend: data.autoSend,
        sendToEmail: data.autoSend && data.sendToEmail ? data.sendToEmail : null,
      });
    },
    onSuccess: (_res, { startedEditor }) => {
      queryClient.invalidateQueries({
        queryKey: ["/api/companies", selectedCompanyId, "recurring-invoices"],
      });
      if (currentEditorRef.current === startedEditor) {
        leaveEditor();
      }
      toast({
        title: translateNow("toasts.recurringInvoiceCreated"),
        description: translateNow("toasts.theRecurringInvoiceTemplateHasBeenCreated"),
      });
    },
    onError: (error: Error) => {
      toast({
        title: translateNow("toasts.error"),
        description: error?.message,
        variant: "destructive",
      });
    },
  });

  const updateMutation = useMutation({
    mutationFn: async ({
      id,
      data,
      totalGenerated,
      previousStartDate,
    }: {
      id: string;
      data: RecurringInvoiceFormData;
      totalGenerated: number | null | undefined;
      previousStartDate: string;
      startedEditor: string | undefined;
    }) => {
      const startDate = format(data.startDate, "yyyy-MM-dd");
      return await apiRequest("PATCH", `/api/recurring-invoices/${id}`, {
        // Always sent so changing or clearing the contact updates the link.
        contactId: data.contactId || null,
        customerName: data.customerName,
        customerTrn: data.customerTrn || null,
        currency: data.currency,
        frequency: data.frequency,
        startDate,
        ...editNextRunDate({
          totalGenerated,
          previousStartDate,
          newStartDate: startDate,
        }),
        endDate: data.endDate ? format(data.endDate, "yyyy-MM-dd") : null,
        lines: data.lines.map(linePayload),
        autoIssue: data.autoIssue,
        autoSend: data.autoSend,
        sendToEmail: data.autoSend && data.sendToEmail ? data.sendToEmail : null,
      });
    },
    onSuccess: (_res, { startedEditor }) => {
      queryClient.invalidateQueries({
        queryKey: ["/api/companies", selectedCompanyId, "recurring-invoices"],
      });
      if (currentEditorRef.current === startedEditor) {
        leaveEditor();
      }
      toast({
        title: translateNow("toasts.recurringInvoiceUpdated"),
        description: translateNow("toasts.theRecurringInvoiceTemplateHasBeenUpdated"),
      });
    },
    onError: (error: Error) => {
      toast({
        title: translateNow("toasts.error"),
        description: error?.message,
        variant: "destructive",
      });
    },
  });

  const toggleMutation = useMutation({
    mutationFn: async (id: string) => {
      return await apiRequest("PATCH", `/api/recurring-invoices/${id}/toggle`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ["/api/companies", selectedCompanyId, "recurring-invoices"],
      });
    },
    onError: (error: Error) => {
      toast({
        title: translateNow("toasts.error"),
        description: error?.message,
        variant: "destructive",
      });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: string) => {
      return await apiRequest("DELETE", `/api/recurring-invoices/${id}`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ["/api/companies", selectedCompanyId, "recurring-invoices"],
      });
      toast({
        title: translateNow("toasts.deleted"),
        description: translateNow("toasts.recurringInvoiceHasBeenDeleted"),
      });
    },
    onError: (error: Error) => {
      toast({
        title: translateNow("toasts.error"),
        description: error?.message,
        variant: "destructive",
      });
    },
  });

  const handleCreate = () => {
    setEditingItem(null);
    setSeededFrom(null);
    setSeeded(false);
    form.reset({
      contactId: "",
      customerName: "",
      customerTrn: "",
      currency: baseCurrency,
      frequency: "monthly",
      startDate: uaeTodayAsLocalDate(),
      endDate: null,
      lines: [{ description: "", quantity: 1, unitPrice: 0, vatRate: 0.05 }],
      autoIssue: true,
      autoSend: false,
      sendToEmail: "",
    });
    setEditorOpen(true);
  };

  const handleEdit = (item: RecurringInvoice) => {
    setSeededFrom(null);
    setSeeded(false);
    setEditingItem(item);
    let parsedLines = [{ description: "", quantity: 1, unitPrice: 0, vatRate: 0.05 }];
    try {
      parsedLines = JSON.parse(item.linesJson);
    } catch {
      // keep default
    }
    form.reset({
      contactId: item.contactId || "",
      customerName: item.customerName,
      customerTrn: item.customerTrn || "",
      currency: item.currency,
      frequency: item.frequency as "weekly" | "monthly" | "quarterly" | "yearly",
      startDate: parseCalendarDate(item.startDate),
      endDate: item.endDate ? parseCalendarDate(item.endDate) : null,
      lines: parsedLines.map((l: { vatSupplyType?: string } & (typeof parsedLines)[number]) => ({
        description: l.description,
        quantity: Number(l.quantity),
        unitPrice: Number(l.unitPrice),
        vatRate: Number(l.vatRate),
        vatSupplyType: l.vatSupplyType ?? undefined,
      })),
      autoIssue: (item as RecurringInvoice & { autoIssue?: boolean }).autoIssue ?? true,
      autoSend: (item as RecurringInvoice & { autoSend?: boolean }).autoSend ?? false,
      sendToEmail: (item as RecurringInvoice & { sendToEmail?: string | null }).sendToEmail ?? "",
    });
    setEditorOpen(true);
  };

  const openNewRecurring = () => {
    if (routed) toNew();
    else handleCreate();
  };

  const openRecurringEditor = (item: RecurringInvoice) => {
    if (routed && editor !== item.id) toEdit(item.id);
    else handleEdit(item);
  };

  /** Closes the editor and returns to the list. */
  function leaveEditor() {
    loadedEditorRef.current = null;
    setEditorOpen(false);
    setEditingItem(null);
    setSeededFrom(null);
    setSeeded(false);
    form.reset();
    if (routed && editor) toList();
  }

  const closeEditor = leaveEditor;

  /**
   * WQ1 (7.13): "Make recurring" on an invoice opens this editor seeded from that invoice: its
   * customer, currency, lines and place of supply, monthly from today, issued and emailed
   * automatically to the contact's email (through the email outbox).
   */
  const seedFromInvoice = async (invoiceId: string) => {
    try {
      const inv = await apiRequest("GET", `/api/invoices/${encodeURIComponent(invoiceId)}`);
      if (routed && currentEditorRef.current !== "new") return;
      let email = "";
      if (inv.contactId) {
        const contacts: Array<{ id: string; email?: string | null }> = await apiRequest(
          "GET",
          `/api/companies/${selectedCompanyId}/customer-contacts`
        ).catch(() => []);
        if (routed && currentEditorRef.current !== "new") return;
        email = contacts.find((c) => c.id === inv.contactId)?.email ?? "";
      }
      setEditingItem(null);
      form.reset({
        contactId: inv.contactId ?? undefined,
        placeOfSupplyEmirate: inv.placeOfSupplyEmirate ?? undefined,
        paymentTerms: inv.paymentTerms ?? undefined,
        customerName: inv.customerName ?? "",
        customerTrn: inv.customerTrn ?? "",
        currency: inv.currency ?? baseCurrency,
        frequency: "monthly",
        startDate: uaeTodayAsLocalDate(),
        endDate: null,
        lines: (inv.lines ?? []).map(
          (l: {
            description: string;
            quantity: number | string;
            unitPrice: number | string;
            vatRate: number | string;
            vatSupplyType?: string | null;
          }) => ({
            description: l.description,
            quantity: Number(l.quantity),
            unitPrice: Number(l.unitPrice),
            vatRate: Number(l.vatRate),
            vatSupplyType: l.vatSupplyType ?? undefined,
          })
        ),
        autoIssue: true,
        autoSend: !!email,
        sendToEmail: email,
      });
      setSeededFrom(inv.number ?? null);
      setSeeded(true);
      setEditorOpen(true);
    } catch (error) {
      toast({
        title: translateNow("toasts.error"),
        description: (error as Error)?.message,
        variant: "destructive",
      });
      if (!routed || currentEditorRef.current === "new") {
        handleCreate();
      }
    }
  };

  // The editor routes: a blank template, or the one being edited once the list has loaded.
  useEffect(() => {
    const prev = prevEditorRef.current;
    prevEditorRef.current = editor;
    currentEditorRef.current = editor;
    const fromInvoice =
      typeof window === "undefined"
        ? null
        : new URLSearchParams(window.location.search).get("fromInvoice");
    if (editor === "new") {
      const newKey = fromInvoice ? `new:${fromInvoice}` : "new";
      if (loadedEditorRef.current !== newKey) {
        setItemToDelete(null);
        if (fromInvoice) {
          if (!selectedCompanyId) {
            setEditingItem(null);
            return;
          }
          loadedEditorRef.current = newKey;
          setEditingItem(null);
          setSeededFrom(null);
          setSeeded(false);
          void seedFromInvoice(fromInvoice);
        } else {
          loadedEditorRef.current = newKey;
          handleCreate();
        }
      }
    } else if (editor) {
      if (loadedEditorRef.current !== editor) {
        setItemToDelete(null);
        setSeededFrom(null);
        setSeeded(false);
        if (editingItem && editingItem.id !== editor) {
          setEditingItem(null);
          setEditorOpen(false);
        }
        if (recurringInvoices) {
          const item = recurringInvoices.find((r) => r.id === editor);
          if (item) {
            loadedEditorRef.current = editor;
            handleEdit(item);
          } else {
            loadedEditorRef.current = null;
            setEditingItem(null);
            setEditorOpen(false);
            toList();
          }
        }
      }
    } else if (routed && prev !== undefined) {
      loadedEditorRef.current = null;
      setEditorOpen(false);
      setEditingItem(null);
      setSeededFrom(null);
      setSeeded(false);
      setItemToDelete(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, recurringInvoices, selectedCompanyId]);

  const onSubmit = (data: RecurringInvoiceFormData) => {
    if (routed) {
      if (!editor) return;
      if (editor === "new" && editingItem) {
        toast({
          title: translateNow("toasts.error"),
          description: translateNow("toasts.pleaseTryAgain"),
          variant: "destructive",
        });
        return;
      }
      if (editor !== "new" && (!editingItem || editingItem.id !== editor)) {
        toast({
          title: translateNow("toasts.error"),
          description: translateNow("toasts.pleaseTryAgain"),
          variant: "destructive",
        });
        return;
      }
    }
    const startedEditor = currentEditorRef.current;
    if (editingItem) {
      updateMutation.mutate({
        id: editingItem.id,
        data,
        totalGenerated: editingItem.totalGenerated,
        previousStartDate: String(editingItem.startDate ?? ""),
        startedEditor,
      });
    } else {
      createMutation.mutate({ data, startedEditor });
    }
  };

  /** Per-run amount (subtotal + VAT) from the template lines, for the list's amount column. */
  const cycleTotal = (item: RecurringInvoice): number | null => {
    try {
      const lines = JSON.parse(item.linesJson) as Array<{
        quantity: number | string;
        unitPrice: number | string;
        vatRate?: number | string;
      }>;
      return lines.reduce((sum, l) => {
        const net = Number(l.quantity) * Number(l.unitPrice);
        const rate = Number(l.vatRate ?? 0);
        return sum + net + net * (rate > 1 ? rate / 100 : rate);
      }, 0);
    } catch {
      return null;
    }
  };

  const getFreqLabel = (freq: string) => {
    const key = `invoices.recurring.freq.${freq}`;
    return (FREQUENCIES as readonly string[]).includes(freq) ? t[key] : freq;
  };
  const getStatusLabel = (active: boolean) => statusBadgeText(active ? "active" : "paused", badgeT);
  const allItems = recurringInvoices ?? [];
  const visibleItems = allItems.filter((item) =>
    matchesRecurringSearch(item, searchTerm, {
      frequency: getFreqLabel(item.frequency),
      status: getStatusLabel(item.isActive),
    })
  );
  const hasSearch = searchTerm.trim().length > 0;
  const hasNoMatches = !isLoading && hasSearch && allItems.length > 0 && visibleItems.length === 0;

  if (!selectedCompanyId) {
    return (
      <div className="flex items-center justify-center h-64">
        <p className="text-muted-foreground">{t.noData || "No data available"}</p>
      </div>
    );
  }

  // Spec 3.7: a recurring invoice is written on a full page (EditorShell), not in a modal.
  const cycleSubtotal = watchedLines.reduce(
    (sum, l) => sum + Number(l?.quantity || 0) * Number(l?.unitPrice || 0),
    0
  );
  const cycleVat = watchedLines.reduce(
    (sum, l) =>
      sum + Number(l?.quantity || 0) * Number(l?.unitPrice || 0) * Number(l?.vatRate || 0),
    0
  );
  const cycleAmount = watchedLines.reduce(
    (sum, l) =>
      sum + Number(l?.quantity || 0) * Number(l?.unitPrice || 0) * (1 + Number(l?.vatRate || 0)),
    0
  );
  const recurringEditor = (
    <EditorShell
      testId="dialog-recurring-form"
      className="max-md:[&>.sticky]:bottom-[var(--mobile-nav-height)]"
      backHref="/recurring-invoices"
      backLabel={t["invoices.editor.backRecurring"]}
      eyebrow={t["pages.contactsEyebrow"]}
      title={editingItem ? t["forms.recurring.editTitle"] : t["forms.recurring.newTitle"]}
      description={
        seededFrom && !editingItem
          ? formatMessage(t["invoices.recurringFrom"], {
              number: locale === "ar" ? isolateLtrText(seededFrom) : seededFrom,
            })
          : t["forms.recurring.desc"]
      }
      footerSummary={
        <span className="flex flex-wrap items-baseline gap-x-2" data-testid="editor-total">
          <span>{t["invoices.editor.total"]}</span>
          <Money
            amount={cycleAmount}
            currency={watchedCurrency || "AED"}
            className="text-h3 font-semibold text-foreground"
          />
        </span>
      }
      footer={
        <>
          <Button type="button" variant="ghost" onClick={closeEditor}>
            {t.cancel}
          </Button>
          <Button
            type="submit"
            form="recurring-editor-form"
            className="sm:min-w-32"
            disabled={createMutation.isPending || updateMutation.isPending}
            data-testid="button-submit-recurring"
            {...gate("ledger.post")}
          >
            {createMutation.isPending || updateMutation.isPending ? t["forms.saving"] : t.save}
          </Button>
        </>
      }
    >
      <Form {...form}>
        <form
          id="recurring-editor-form"
          onSubmit={form.handleSubmit(onSubmit)}
          noValidate
          className="min-w-0 space-y-6"
        >
          <FormErrorSummary />
          <FormSection headingLevel={2} title={t["forms.section.customer"]}>
            <FormGrid>
              <FormField
                control={form.control}
                name="contactId"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>{t["invoices.contact"]}</FormLabel>
                    <Select
                      value={field.value || "none"}
                      onValueChange={(val) => {
                        // Radix fires "" when the saved contact is not in the list yet; ignore it.
                        if (val === "") return;
                        const id = val === "none" ? "" : val;
                        field.onChange(id);
                        const c = contacts.find((x) => x.id === id);
                        if (c) {
                          form.setValue("customerName", c.name, { shouldValidate: true });
                          form.setValue("customerTrn", c.trnNumber || "");
                        }
                      }}
                    >
                      <FormControl>
                        <SelectTrigger data-testid="select-recurring-contact">
                          <SelectValue placeholder={t["invoices.chooseCustomer"]} />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        <SelectItem value="none">{t["invoices.noContact"]}</SelectItem>
                        {contacts.map((c) => (
                          <SelectItem key={c.id} value={c.id}>
                            {c.name}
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
                name="customerName"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel required>{t.customerName}</FormLabel>
                    <FormControl>
                      <Input {...field} dir="auto" />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="customerTrn"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>{t.customerTRN}</FormLabel>
                    <FormControl>
                      <Input {...field} ltr inputMode="numeric" placeholder={t["forms.optional"]} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="currency"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>{t["forms.recurring.currency"]}</FormLabel>
                    <Select onValueChange={field.onChange} value={field.value}>
                      <FormControl>
                        <SelectTrigger>
                          <SelectValue />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        {!["AED", "USD", "EUR", "GBP", "SAR"].includes(baseCurrency) && (
                          <SelectItem value={baseCurrency}>{baseCurrency}</SelectItem>
                        )}
                        <SelectItem value="AED">AED</SelectItem>
                        <SelectItem value="USD">USD</SelectItem>
                        <SelectItem value="EUR">EUR</SelectItem>
                        <SelectItem value="GBP">GBP</SelectItem>
                        <SelectItem value="SAR">SAR</SelectItem>
                      </SelectContent>
                    </Select>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </FormGrid>
          </FormSection>

          <FormSection
            headingLevel={2}
            title={t["forms.section.schedule"]}
            description={t["forms.section.scheduleDesc"]}
          >
            <FormGrid>
              <FormField
                control={form.control}
                name="frequency"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel required>{t["forms.recurring.frequency"]}</FormLabel>
                    <Select onValueChange={field.onChange} value={field.value}>
                      <FormControl>
                        <SelectTrigger>
                          <SelectValue />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        {(["weekly", "monthly", "quarterly", "yearly"] as const).map((f) => (
                          <SelectItem key={f} value={f}>
                            {getFreqLabel(f)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <div className="hidden sm:block" aria-hidden />
              <FormField
                control={form.control}
                name="startDate"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel required>{t["forms.recurring.startDate"]}</FormLabel>
                    <Popover>
                      <PopoverTrigger asChild>
                        <FormControl>
                          <Button
                            variant="outline"
                            className={cn(
                              "w-full justify-start text-start font-normal",
                              !field.value && "text-muted-foreground"
                            )}
                          >
                            <CalendarIcon className="h-4 w-4" />
                            {field.value ? formatDate(field.value, locale) : t["pages.pickADate"]}
                          </Button>
                        </FormControl>
                      </PopoverTrigger>
                      <PopoverContent className="w-auto p-0" align="start">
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
                name="endDate"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>{t["forms.recurring.endDate"]}</FormLabel>
                    <Popover>
                      <PopoverTrigger asChild>
                        <FormControl>
                          <Button
                            variant="outline"
                            className={cn(
                              "w-full justify-start text-start font-normal",
                              !field.value && "text-muted-foreground"
                            )}
                          >
                            <CalendarIcon className="h-4 w-4" />
                            {field.value
                              ? formatDate(field.value, locale)
                              : t["forms.recurring.indefinite"]}
                          </Button>
                        </FormControl>
                      </PopoverTrigger>
                      <PopoverContent className="w-auto p-0" align="start">
                        <Calendar
                          mode="single"
                          selected={field.value || undefined}
                          onSelect={(date) => field.onChange(date || null)}
                          initialFocus
                        />
                      </PopoverContent>
                    </Popover>
                    <FormDescription>{t["forms.recurring.endDateHelp"]}</FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </FormGrid>
            <div className="space-y-3 rounded-lg bg-surface-sunken/60 p-4">
              <FormField
                control={form.control}
                name="autoIssue"
                render={({ field }) => (
                  <FormItem className="flex items-center gap-3 space-y-0">
                    <FormControl>
                      <input
                        type="checkbox"
                        className="h-4 w-4 accent-primary"
                        checked={field.value}
                        onChange={(e) => field.onChange(e.target.checked)}
                        data-testid="checkbox-recurring-auto-issue"
                      />
                    </FormControl>
                    <FormLabel className="font-normal">{t["invoices.autoIssue"]}</FormLabel>
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="autoSend"
                render={({ field }) => (
                  <FormItem className="flex items-center gap-3 space-y-0">
                    <FormControl>
                      <input
                        type="checkbox"
                        className="h-4 w-4 accent-primary"
                        checked={field.value}
                        onChange={(e) => field.onChange(e.target.checked)}
                        data-testid="checkbox-recurring-auto-send"
                      />
                    </FormControl>
                    <FormLabel className="font-normal">{t["invoices.autoSend"]}</FormLabel>
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="sendToEmail"
                render={({ field }) => (
                  <FormItem className="sm:max-w-sm">
                    <FormLabel className="sr-only">{t["invoices.sendToEmail"]}</FormLabel>
                    <FormControl>
                      <Input
                        type="email"
                        placeholder={t["invoices.sendToEmail"]}
                        {...field}
                        data-testid="input-recurring-send-to"
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>
          </FormSection>

          <FormSection
            headingLevel={2}
            title={t["forms.section.lines"]}
            actions={
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  append({ description: "", quantity: 1, unitPrice: 0, vatRate: 0.05 })
                }
              >
                <Plus className="h-4 w-4" />
                {t.addLine}
              </Button>
            }
          >
            <LineItemList>
              {fields.map((field, index) => (
                <LineItem
                  key={field.id}
                  index={index}
                  onRemove={() => remove(index)}
                  canRemove={fields.length > 1}
                  gridClassName="sm:grid-cols-[6rem_8rem_7rem_minmax(0,1fr)]"
                  main={
                    <FormField
                      control={form.control}
                      name={`lines.${index}.description`}
                      render={({ field }) => (
                        <FormItem>
                          <FormControl>
                            <Input
                              {...field}
                              dir="auto"
                              placeholder={t.description}
                              aria-label={formatMessage(t["forms.lineDescription"], {
                                n: index + 1,
                              })}
                            />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  }
                >
                  <FormField
                    control={form.control}
                    name={`lines.${index}.quantity`}
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel className={lineLabelClass}>{t["forms.col.qty"]}</FormLabel>
                        <FormControl>
                          <Input {...field} type="number" step="0.01" />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={form.control}
                    name={`lines.${index}.unitPrice`}
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel className={lineLabelClass}>{t["forms.col.unitPrice"]}</FormLabel>
                        <FormControl>
                          <Input {...field} type="number" step="0.01" />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={form.control}
                    name={`lines.${index}.vatRate`}
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel className={lineLabelClass}>{t["forms.col.vat"]}</FormLabel>
                        <Select
                          onValueChange={(val) => field.onChange(parseFloat(val))}
                          defaultValue={String(field.value)}
                        >
                          <FormControl>
                            <SelectTrigger>
                              <SelectValue />
                            </SelectTrigger>
                          </FormControl>
                          <SelectContent>
                            <SelectItem value="0.05">5%</SelectItem>
                            <SelectItem value="0">0%</SelectItem>
                          </SelectContent>
                        </Select>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <LineAmount label={t["forms.col.amount"]}>
                    <Money
                      amount={
                        Number(watchedLines[index]?.quantity || 0) *
                        Number(watchedLines[index]?.unitPrice || 0) *
                        (1 + Number(watchedLines[index]?.vatRate || 0))
                      }
                      currency={watchedCurrency || "AED"}
                    />
                  </LineAmount>
                </LineItem>
              ))}
            </LineItemList>
            <FormTotals
              rows={[
                {
                  label: <T k="pages.subtotal" />,
                  value: <Money amount={cycleSubtotal} currency={watchedCurrency || "AED"} />,
                },
                {
                  label: t["forms.col.vat"],
                  value: <Money amount={cycleVat} currency={watchedCurrency || "AED"} />,
                },
              ]}
              total={{
                label: <T k="pages.total2" />,
                value: <Money amount={cycleAmount} currency={watchedCurrency || "AED"} />,
              }}
            />
          </FormSection>
        </form>
      </Form>
    </EditorShell>
  );

  if (editor && editor !== "new" && editingItem?.id !== editor) {
    return isLoading ? <PageSkeleton variant="form" /> : null;
  }
  if (editor === "new" && editingItem) {
    return <PageSkeleton variant="form" />;
  }
  if (editorOpen || editor) return recurringEditor;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Sales"
        title={(t as any).recurringInvoices || "Recurring Invoices"}
        description={t["invoices.recurringManageRecurringInvoiceTemplates"]}
        actions={
          <Button onClick={openNewRecurring} {...gate("ledger.post")}>
            <Plus className="w-4 h-4" />
            {t["forms.recurring.newTitle"]}
          </Button>
        }
      />

      <div role="status" aria-atomic="true" className="sr-only">
        {hasNoMatches ? t["invoices.recurring.noMatchTitle"] : ""}
      </div>

      <ListQueryTable
        query={recurringQuery}
        rowCount={visibleItems.length}
        toolbar={
          allItems.length > 0 || hasSearch ? (
            <div className="flex w-full max-w-md items-center gap-2 rounded-md border border-input bg-background px-3 focus-within:ring-2 focus-within:ring-ring">
              <Search className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
              <Input
                ref={searchInputRef}
                type="search"
                dir="auto"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder={t["invoices.recurring.searchPlaceholder"]}
                aria-label={t["invoices.recurring.searchLabel"]}
                className="min-w-0 flex-1 border-0 bg-transparent px-0 shadow-none focus-visible:ring-0 focus-visible:ring-offset-0"
                data-testid="input-search-recurring"
              />
            </div>
          ) : undefined
        }
        columnLabels={[t.customerName, t.status]}
        testId="recurring-invoices-table"
        empty={
          hasNoMatches
            ? {
                icon: Search,
                title: t["invoices.recurring.noMatchTitle"],
                description: t["invoices.recurring.noMatchBody"],
                action: {
                  label: t["invoices.recurring.clearSearch"],
                  onClick: () => {
                    setSearchTerm("");
                    searchInputRef.current?.focus();
                  },
                },
              }
            : {
                icon: CalendarDays,
                title: t["invoices.recurring.emptyTitle"],
                description: t["invoices.recurring.emptyBody"],
                action: canPostTemplates
                  ? {
                      label: t["invoices.recurring.newAction"],
                      onClick: openNewRecurring,
                    }
                  : undefined,
              }
        }
      >
        <Table className="row-cards">
          <TableHeader>
            <TableRow>
              <TableHead className="w-full">{t.customerName || "Customer"}</TableHead>
              <TableHead>{t["invoices.recurring.colFrequency"]}</TableHead>
              <TableHead>{t["invoices.recurringNextRunDate"]}</TableHead>
              <TableHead data-numeric="">{t["screens.perRun"]}</TableHead>
              <TableHead data-numeric="">{t["invoices.recurring.colGenerated"]}</TableHead>
              <TableHead>{t.status || "Status"}</TableHead>
              <TableHead>
                <span className="sr-only">{t.actions || "Actions"}</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {visibleItems.map((item) => (
              <TableRow key={item.id}>
                <TableCell data-truncate="" data-cell="title" dir="auto" className="font-medium">
                  {item.customerName}
                </TableCell>
                <TableCell data-nowrap="" data-cell="meta" className="text-muted-foreground">
                  {getFreqLabel(item.frequency)}
                </TableCell>
                <TableCell data-nowrap="" data-cell="meta" className="text-muted-foreground">
                  {formatDate(item.nextRunDate, locale)}
                </TableCell>
                <MoneyCell
                  amount={cycleTotal(item)}
                  currency={item.currency}
                  className="font-medium"
                  data-cell="amount"
                />
                <TableCell data-numeric="" className="text-muted-foreground">
                  {item.totalGenerated}
                </TableCell>
                <TableCell data-nowrap="" data-cell="status">
                  <StatusBadge status={item.isActive ? "active" : "paused"} />
                </TableCell>
                <TableCell data-cell="actions">
                  <RowActions
                    collapseOnMobile
                    menu={
                      <>
                        <DropdownMenuItem
                          onClick={() => toggleMutation.mutate(item.id)}
                          disabled={!canPostTemplates}
                        >
                          {item.isActive ? (
                            <>
                              <Pause aria-hidden />
                              {t["invoices.recurring.pause"]}
                            </>
                          ) : (
                            <>
                              <Play aria-hidden />
                              {t["invoices.recurring.resume"]}
                            </>
                          )}
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          onClick={() => setItemToDelete(item.id)}
                          disabled={!canPostTemplates}
                          className="text-destructive focus:text-destructive"
                        >
                          <Trash2 aria-hidden />
                          {t.delete || "Delete"}
                        </DropdownMenuItem>
                      </>
                    }
                  >
                    <RowActionButton
                      label={t.edit || "Edit"}
                      icon={Edit}
                      onClick={() => openRecurringEditor(item)}
                      {...gate("ledger.post")}
                    />
                  </RowActions>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </ListQueryTable>

      <AlertDialog
        open={!!itemToDelete}
        onOpenChange={(open) => {
          if (!open) setItemToDelete(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T k="pages.deleteRecurringInvoice" />
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T k="invoices.recurringDeleteConfirm" />
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              <T k="pages.cancel" />
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (itemToDelete) {
                  deleteMutation.mutate(itemToDelete);
                  setItemToDelete(null);
                }
              }}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              <T k="pages.delete" />
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
