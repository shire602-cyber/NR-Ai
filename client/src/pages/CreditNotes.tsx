import { MiddleTruncate } from "@/components/ui/middle-truncate";
import { T } from "@/components/layout/T";
import {
  FormErrorSummary,
  FormGrid,
  FormSection,
  FormTotals,
  LineAmount,
  LineItem,
  LineItemList,
  formSpanFull,
  lineLabelClass,
} from "@/components/ui/form-layout";
import { PageHeader } from "@/components/ui/page-header";
import { EditorShell } from "@/components/ui/editor-shell";
import { useEditorRoute } from "@/hooks/useEditorRoute";
import { useState, useEffect, useMemo, useRef } from "react";
import { Switch } from "@/components/ui/switch";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useForm, useFieldArray } from "react-hook-form";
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
} from "@/components/ui/form";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { StatusBadge } from "@/components/ui/badge";
import { DocumentListTable } from "@/components/documents/DocumentListTable";
import { DocumentSearchInput } from "@/components/documents/DocumentSearchInput";
import { matchesDocumentSearch } from "@/lib/document-search";
import { MoneyCell, Money } from "@/components/ui/money";
import { RowActions, RowActionButton } from "@/components/ui/row-actions";
import { Link } from "wouter";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { useToast } from "@/hooks/use-toast";
import { useSubmitGate } from "@/hooks/use-submit-gate";
import { useUnconfirmedSave } from "@/hooks/use-unconfirmed-save";
import { UnconfirmedSaveNotice } from "@/components/UnconfirmedSaveNotice";
import { clearUnconfirmedSave, isNoAnswerError, markUnconfirmedSave } from "@/lib/submit-guard";
import { keyedRequest, releaseRequestKey, takeReplayed } from "@/lib/request-key";
import { useRequestKeyScope } from "@/hooks/use-request-key-scope";
import { formatMessage, useTranslation, translateNow } from "@/lib/i18n";
import { isolateLtrText } from "@/lib/format-bidi";
import { useDefaultCompany } from "@/hooks/useDefaultCompany";
import { useSubscription } from "@/hooks/useSubscription";
import { useCompanyPermission } from "@/hooks/useCompanyPermission";
import { UpgradePrompt } from "@/components/UpgradePrompt";
import { formatDate } from "@/lib/format";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { markCompanyFiguresStale } from "@/lib/company-figures";
import { Plus, CalendarIcon, Trash2, Download, FileText, Loader2, Ban } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  creditLineBaseFils,
  creditLineFromInvoiceLine,
  creditLinePayload,
  previewCreditTotals,
  type CreditFormLine,
  type InvoiceDiscount,
  type InvoiceLineForCredit,
} from "@/lib/credit-note-lines";
import { isAspHeld } from "@/lib/einvoiceVoid";
import { useEInvoiceListEvidence } from "@/components/einvoice/use-einvoice";

const creditNoteLineSchema = z.object({
  description: z.string().min(1, "forms.errors.descriptionRequired"),
  quantity: z.coerce.number().min(0.01, "forms.errors.quantityPositive"),
  unitPrice: z.coerce.number().min(0, "forms.errors.pricePositive"),
  vatRate: z.coerce.number().default(0.05),
  // WQ1 (7.15): a line prefilled from the invoice keeps its VAT treatment (VAT per line).
  vatSupplyType: z.string().optional(),
  // Carried from the invoice line (see lib/credit-note-lines.ts); not edited on this form.
  discountType: z.enum(["amount", "percent"]).optional(),
  discountValue: z.number().optional(),
  productId: z.string().optional(),
  costCenterId: z.string().optional(),
  revenueAccountId: z.string().optional(),
  marginScheme: z.boolean().optional(),
  marginPurchaseCost: z.number().optional(),
  sourceQuantity: z.number().optional(),
});

/** VAT rate and supply type sent for a credit-note line (the invoice line's own treatment). */
function creditLineVat(l: { vatRate: number; vatSupplyType?: string }) {
  const vat = Number(l.vatRate) > 0 ? Number(l.vatRate) : 0;
  const supply =
    l.vatSupplyType && vat > 0 === (l.vatSupplyType === "standard_rated")
      ? l.vatSupplyType
      : vat > 0
        ? "standard_rated"
        : "zero_rated";
  return { vatRate: vat, vatSupplyType: supply };
}

const creditNoteSchema = z.object({
  companyId: z.string().guid(),
  // The server assigns the number when the draft is created; the field only shows it.
  number: z.string().optional(),
  invoiceId: z.string().optional(),
  // Display only: the customer comes from the chosen invoice and is not sent on save.
  customerName: z.string().optional(),
  customerTrn: z.string().optional(),
  date: z.date(),
  reason: z.string().min(1, "forms.errors.reasonRequired"),
  // S1 (W4-B): product lines go back into stock (default) or are written off.
  restock: z.boolean().default(true),
  lines: z.array(creditNoteLineSchema).min(1, "forms.errors.lineItemRequired"),
});

type CreditNoteFormData = z.infer<typeof creditNoteSchema>;

interface CreditNote {
  id: string;
  companyId: string;
  number: string;
  invoiceId?: string;
  invoiceNumber?: string;
  customerName: string;
  customerTrn?: string;
  date: string;
  reason: string;
  lines: Array<{ description: string; quantity: number; unitPrice: number; vatRate: number }>;
  subtotal: number;
  vatAmount: number;
  total: number;
  currency: string;
  status: string;
  einvoiceStatus?: string | null;
  einvoiceProviderMessageId?: string | null;
}

interface Invoice {
  id: string;
  number: string;
  customerName: string;
  customerTrn?: string | null;
}

export default function CreditNotes() {
  const { t, locale } = useTranslation();
  const { toast } = useToast();
  const { company: _company, companyId: selectedCompanyId } = useDefaultCompany();
  const { canAccess, getRequiredTier, isLoading: subLoading } = useSubscription();
  const { gate } = useCompanyPermission();
  const { routed, editor, toNew, toList } = useEditorRoute("/credit-notes");
  const [editorOpen, setEditorOpen] = useState(false);

  const creditNotesQuery = useQuery<CreditNote[]>({
    queryKey: ["/api/companies", selectedCompanyId, "credit-notes"],
    enabled: !!selectedCompanyId,
  });
  const [search, setSearch] = useState("");
  const creditNotes = useMemo(() => creditNotesQuery.data ?? [], [creditNotesQuery.data]);
  // T-359: the ASP evidence (delivery/reporting) for the loaded credit notes, 100 ids per request.
  const evidenceBatches = useMemo(() => {
    const ids = creditNotes.filter((c) => c.status === "issued").map((c) => c.id);
    const batches: string[][] = [];
    for (let i = 0; i < ids.length; i += 100) batches.push(ids.slice(i, i + 100));
    return batches;
  }, [creditNotes]);
  const einvoiceEvidence = useEInvoiceListEvidence(selectedCompanyId, evidenceBatches);
  const aspHeldIds = useMemo(
    () =>
      new Set(
        creditNotes
          .filter((c) => isAspHeld({ ...c, doc: einvoiceEvidence[c.id]?.doc }))
          .map((c) => c.id)
      ),
    [creditNotes, einvoiceEvidence]
  );
  const visibleCreditNotes = creditNotes.filter((c) =>
    matchesDocumentSearch(search, c.number, c.customerName, c.invoiceNumber)
  );

  const { data: invoices = [] } = useQuery<Invoice[]>({
    queryKey: ["/api/companies", selectedCompanyId, "invoices"],
    // R20-05: the list endpoint paginates by default; the picker needs every invoice.
    queryFn: () => apiRequest("GET", `/api/companies/${selectedCompanyId}/invoices?all=true`),
    enabled: !!selectedCompanyId,
  });

  const form = useForm<CreditNoteFormData>({
    resolver: zodResolver(creditNoteSchema),
    defaultValues: {
      companyId: selectedCompanyId || "",
      number: "",
      invoiceId: "",
      customerName: "",
      customerTrn: "",
      date: uaeTodayAsLocalDate(),
      reason: "",
      restock: true,
      lines: [{ description: "", quantity: 1, unitPrice: 0, vatRate: 0.05 }],
    },
  });

  useEffect(() => {
    if (selectedCompanyId) {
      form.setValue("companyId", selectedCompanyId);
    }
  }, [selectedCompanyId, form]);

  const { fields, append, remove } = useFieldArray({
    control: form.control,
    name: "lines",
  });

  const submitGate = useSubmitGate();
  const unconfirmedKey = `credit-note:${selectedCompanyId ?? "draft"}`;
  const createUnconfirmed = useUnconfirmedSave(editorOpen || editor ? unconfirmedKey : "");
  // One key per credit-note form attempt: kept through retries and edits, new when reopened.
  const requestScope = `credit-note:${selectedCompanyId ?? "draft"}`;
  useRequestKeyScope(editorOpen || editor ? requestScope : "");

  const createMutation = useMutation({
    networkMode: "always",
    // R03-21: standalone credit notes are created as drafts against an issued
    // invoice (strict contract: no number / companyId / customer fields).
    mutationFn: (data: CreditNoteFormData) =>
      keyedRequest(
        "POST",
        `/api/companies/${selectedCompanyId}/credit-notes`,
        {
          invoiceId: data.invoiceId,
          reason: data.reason,
          restock: data.restock !== false,
          date: format(data.date, "yyyy-MM-dd"),
          lines: data.lines.map((l) => creditLinePayload(l, creditLineVat(l))),
        },
        requestScope
      ),
    onSuccess: () => {
      const alreadySaved = takeReplayed(requestScope);
      releaseRequestKey(requestScope);
      clearUnconfirmedSave(unconfirmedKey);
      createUnconfirmed.settled();
      queryClient.invalidateQueries({
        queryKey: ["/api/companies", selectedCompanyId, "credit-notes"],
      });
      toast(
        alreadySaved
          ? { title: translateNow("forms.requestKey.alreadySaved") }
          : {
              title: translateNow("toasts.creditNoteCreated"),
              description: translateNow("toasts.yourCreditNoteHasBeenCreatedSuccessfully"),
            }
      );
      leaveEditor();
    },
    onError: (error: any) => {
      if (isNoAnswerError(error)) {
        markUnconfirmedSave(unconfirmedKey);
        createUnconfirmed.markNoAnswer();
        queryClient.invalidateQueries({
          queryKey: ["/api/companies", selectedCompanyId, "credit-notes"],
        });
        return;
      }
      toast({
        variant: "destructive",
        title: translateNow("toasts.failedToCreateCreditNote"),
        description: error?.message || translateNow("toasts.pleaseTryAgain"),
      });
    },
  });

  // R03-21: issue posts the mirrored reversal through the ledger kernel; void
  // reverses it and restores the invoice balance; drafts can be deleted.
  const lifecycleMutation = useMutation({
    mutationFn: ({ id, action }: { id: string; action: "issue" | "void" | "delete" }) =>
      action === "delete"
        ? apiRequest("DELETE", `/api/credit-notes/${id}`)
        : apiRequest("POST", `/api/credit-notes/${id}/${action}`, {}),
    onMutate: () => ({ companyId: selectedCompanyId }),
    onSuccess: (_r: unknown, vars: { id: string; action: "issue" | "void" | "delete" }, ctx) => {
      if (vars.action !== "delete" && ctx?.companyId)
        markCompanyFiguresStale(queryClient, ctx.companyId);
      queryClient.invalidateQueries({
        queryKey: ["/api/companies", selectedCompanyId, "credit-notes"],
      });
      queryClient.invalidateQueries({
        queryKey: ["/api/companies", selectedCompanyId, "invoices"],
      });
    },
    onError: (error: Error) => {
      toast({ variant: "destructive", title: t["invoices.error"], description: error?.message });
    },
  });

  const resetForm = () => {
    form.reset({
      companyId: selectedCompanyId || "",
      number: "",
      invoiceId: "",
      customerName: "",
      customerTrn: "",
      date: uaeTodayAsLocalDate(),
      reason: "",
      restock: true,
      lines: [{ description: "", quantity: 1, unitPrice: 0, vatRate: 0.05 }],
    });
  };

  const openNewCreditNote = () => {
    if (routed) toNew();
    else setEditorOpen(true);
  };

  /** Closes the editor and returns to the list. */
  function leaveEditor() {
    setEditorOpen(false);
    resetForm();
    if (routed && editor) toList();
  }

  const closeEditor = leaveEditor;

  /**
   * WQ1 (7.15): "Credit note" on an invoice opens /credit-notes/new?invoiceId=<id>: the invoice's
   * lines are prefilled so part of it can be credited (remove lines, lower quantities or prices;
   * each line keeps its VAT treatment and posts through the credit-note issue).
   */
  const [prefilledFrom, setPrefilledFrom] = useState<string | null>(null);
  const [prefilledInvoice, setPrefilledInvoice] = useState<Invoice | null>(null);
  const [documentCurrency, setDocumentCurrency] = useState("AED");
  // The invoice's whole-invoice discount: the server shares it over the credited lines; the form
  // shows it and the resulting total before saving.
  const [invoiceDiscount, setInvoiceDiscount] = useState<InvoiceDiscount | null>(null);
  // Set once the user touches the stock switch (or it was switched off for a price-only credit).
  const restockTouched = useRef(false);
  const [restockAutoOff, setRestockAutoOff] = useState(false);
  const prefillFromInvoice = async (invoiceId: string) => {
    try {
      const inv = await apiRequest("GET", `/api/invoices/${encodeURIComponent(invoiceId)}`);
      // The invoice is an option of the picker before the form names it (a Select whose value
      // has no option clears it).
      setPrefilledInvoice({ id: inv.id, number: inv.number, customerName: inv.customerName });
      await new Promise((r) => setTimeout(r, 0));
      form.reset({
        companyId: selectedCompanyId || "",
        number: "",
        invoiceId: inv.id,
        customerName: inv.customerName ?? "",
        customerTrn: inv.customerTrn ?? "",
        date: uaeTodayAsLocalDate(),
        reason: "",
        restock: true,
        lines: (inv.lines ?? []).map((l: InvoiceLineForCredit) => creditLineFromInvoiceLine(l)),
      });
      restockTouched.current = false;
      setRestockAutoOff(false);
      setInvoiceDiscount(
        inv.discountType === "amount" || inv.discountType === "percent"
          ? {
              type: inv.discountType,
              value: Number(inv.discountValue ?? 0),
              baseFils: (inv.lines ?? []).reduce(
                (sum: number, l: InvoiceLineForCredit) =>
                  sum + creditLineBaseFils(creditLineFromInvoiceLine(l)),
                0
              ),
            }
          : null
      );
      setPrefilledFrom(inv.number ?? null);
      setDocumentCurrency(inv.currency || "AED");
    } catch (error) {
      toast({
        variant: "destructive",
        title: t["invoices.error"],
        description: (error as Error)?.message,
      });
    }
  };

  // /credit-notes/new opens the blank editor (prefilled from ?invoiceId= when given).
  useEffect(() => {
    if (editor !== "new") return;
    setEditorOpen(true);
    const invoiceId =
      typeof window === "undefined"
        ? null
        : new URLSearchParams(window.location.search).get("invoiceId");
    if (invoiceId && selectedCompanyId) void prefillFromInvoice(invoiceId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, selectedCompanyId]);

  const onSubmit = async (data: CreditNoteFormData) => {
    if (!createUnconfirmed.canSubmit || !submitGate.begin()) return;
    const noteData = {
      ...data,
      companyId: selectedCompanyId!,
      // Every field of the line goes through, including the product, discount and margin carried
      // from the invoice (the server returns stock and credits the discounted price from them).
      lines: fields.map((_, index) => data.lines[index]),
    };

    createUnconfirmed.setConfirmed(false);
    createMutation.mutate(noteData, { onSettled: () => submitGate.end() });
  };

  const watchLines = form.watch("lines");
  const preview = previewCreditTotals(watchLines as CreditFormLine[], invoiceDiscount);
  const subtotal = preview.subtotal;
  const vatAmount = preview.vat;
  const total = preview.total;
  const discountTotal = preview.lineDiscount + preview.invoiceDiscount;
  const stockLines = watchLines.filter((l) => l.productId);

  if (subLoading) {
    return (
      <div className="flex items-center justify-center min-h-[60vh]">
        <Loader2 className="w-8 h-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (!canAccess("creditNotes")) {
    return (
      <div className="max-w-2xl mx-auto mt-16">
        <UpgradePrompt
          feature="creditNotes"
          requiredTier={getRequiredTier("creditNotes")}
          description={t["creditNotes.issueCreditNotesAgainstInvoices"]}
        />
      </div>
    );
  }

  // Spec 3.7: a credit note is written on a full page (EditorShell), not in a modal. Credit notes
  // are created as drafts and replaced, never edited (the server answers PUT with a 409).
  const creditNoteEditor = (
    <EditorShell
      testId="dialog-credit-note-form"
      backHref="/credit-notes"
      backLabel={t["invoices.editor.backCreditNotes"]}
      eyebrow="Sales"
      title={t["screens.newCreditNote"]}
      description={
        prefilledFrom
          ? formatMessage(t["invoices.creditFrom"], {
              number: locale === "ar" ? isolateLtrText(prefilledFrom) : prefilledFrom,
            })
          : t["forms.creditNote.newDesc"]
      }
      footerSummary={
        <span className="flex flex-wrap items-baseline gap-x-2" data-testid="editor-total">
          <span>{t["invoices.editor.total"]}</span>
          <Money
            amount={total}
            currency={documentCurrency}
            className="text-h3 font-semibold text-foreground"
          />
        </span>
      }
      footer={
        <>
          <Button type="button" variant="ghost" onClick={closeEditor}>
            <T k="pages.cancel" />
          </Button>
          <Button
            type="submit"
            form="credit-note-editor-form"
            className="sm:min-w-32"
            disabled={createMutation.isPending || !createUnconfirmed.canSubmit}
            data-testid="button-submit-credit-note"
          >
            {createMutation.isPending ? t["forms.saving"] : t.save}
          </Button>
        </>
      }
    >
      <Form {...form}>
        <form
          id="credit-note-editor-form"
          onSubmit={form.handleSubmit(onSubmit)}
          noValidate
          className="min-w-0 space-y-6"
        >
          <FormErrorSummary />
          <FormSection headingLevel={2} title={t["forms.section.document"]}>
            <FormGrid>
              <FormField
                control={form.control}
                name="number"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>
                      <T k="pages.creditNoteNumber" />
                    </FormLabel>
                    <FormControl>
                      <Input
                        {...field}
                        ltr
                        readOnly
                        placeholder={t["invoices.numberAssignedOnSave"]}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="invoiceId"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>
                      <T k="pages.relatedInvoice" />
                    </FormLabel>
                    <Select
                      onValueChange={(val) => {
                        field.onChange(val);
                        const picked = invoices.find((i) => i.id === val);
                        if (picked) {
                          form.setValue("customerName", picked.customerName ?? "");
                          form.setValue("customerTrn", picked.customerTrn ?? "");
                        }
                      }}
                      value={field.value || ""}
                    >
                      <FormControl>
                        <SelectTrigger>
                          <SelectValue placeholder={t["screens.selectInvoiceOptional"]} />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        {[
                          ...invoices,
                          ...(prefilledInvoice &&
                          !invoices.some((i) => i.id === prefilledInvoice.id)
                            ? [prefilledInvoice]
                            : []),
                        ].map((inv: Invoice) => (
                          <SelectItem key={inv.id} value={inv.id}>
                            {inv.number} - {inv.customerName}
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
                name="reason"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel required>
                      <T k="pages.reason" />
                    </FormLabel>
                    <FormControl>
                      <Input {...field} dir="auto" placeholder={t["screens.creditNoteReason"]} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="restock"
                render={({ field }) => (
                  <FormItem
                    className={cn(
                      formSpanFull,
                      "flex items-center justify-between gap-3 rounded-md border p-3"
                    )}
                  >
                    <div className="space-y-1">
                      <FormLabel>
                        <T k="pages.creditNoteRestock" />
                      </FormLabel>
                      <p className="text-xs text-muted-foreground">
                        <T k="pages.creditNoteRestockHint" />
                      </p>
                      {stockLines.length > 0 && (
                        <p className="text-xs" data-testid="credit-restock-effect">
                          {field.value !== false
                            ? formatMessage(t["invoices.credit.restockLines"], {
                                items: stockLines
                                  .map((l) => `${l.description} × ${l.quantity}`)
                                  .join(", "),
                              })
                            : t["invoices.credit.restockOff"]}
                          {restockAutoOff ? ` ${t["invoices.credit.restockAuto"]}` : ""}
                        </p>
                      )}
                    </div>
                    <FormControl>
                      <Switch
                        checked={field.value !== false}
                        onCheckedChange={(v) => {
                          restockTouched.current = true;
                          setRestockAutoOff(false);
                          field.onChange(v);
                        }}
                        data-testid="switch-credit-note-restock"
                      />
                    </FormControl>
                  </FormItem>
                )}
              />
            </FormGrid>
          </FormSection>

          <FormSection headingLevel={2} title={t["forms.section.customer"]}>
            <FormGrid>
              <FormItem>
                <FormLabel>
                  <T k="pages.customerName" />
                </FormLabel>
                <Input
                  value={form.watch("customerName") ?? ""}
                  readOnly
                  dir="auto"
                  data-testid="credit-note-customer-name"
                />
              </FormItem>
              {form.watch("customerTrn") ? (
                <FormItem>
                  <FormLabel>
                    <T k="pages.customerTrn" />
                  </FormLabel>
                  <Input
                    value={form.watch("customerTrn") ?? ""}
                    readOnly
                    ltr
                    data-testid="credit-note-customer-trn"
                  />
                </FormItem>
              ) : null}
            </FormGrid>
          </FormSection>

          <FormSection
            headingLevel={2}
            title={<T k="pages.lineItems" />}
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
                <T k="pages.addLine" />
              </Button>
            }
          >
            <LineItemList>
              {fields.map((field, index) => (
                <LineItem
                  key={field.id}
                  index={index}
                  onRemove={fields.length > 1 ? () => remove(index) : undefined}
                  canRemove={fields.length > 1}
                  gridClassName="sm:grid-cols-[5.5rem_7.5rem_9.5rem_minmax(0,1fr)]"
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
                              aria-label={formatMessage(t["forms.lineDescription"], {
                                n: index + 1,
                              })}
                              placeholder={t.description}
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
                          <Input
                            type="number"
                            step="0.01"
                            name={field.name}
                            ref={field.ref}
                            onBlur={field.onBlur}
                            placeholder={t["screens.qty"]}
                            value={field.value ?? ""}
                            onChange={(e) =>
                              field.onChange(e.target.value ? parseFloat(e.target.value) : "")
                            }
                          />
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
                          <Input
                            type="number"
                            step="0.01"
                            name={field.name}
                            ref={field.ref}
                            onBlur={field.onBlur}
                            placeholder={t["screens.price"]}
                            value={field.value ?? ""}
                            onChange={(e) => {
                              field.onChange(e.target.value ? parseFloat(e.target.value) : "");
                              // A lower price on a stocked line whose quantity is not being
                              // returned is a price credit: do not put stock back by accident.
                              const l = watchLines[index];
                              if (
                                l?.productId &&
                                !restockTouched.current &&
                                Number(l.quantity) >= Number(l.sourceQuantity ?? l.quantity)
                              ) {
                                form.setValue("restock", false, { shouldDirty: true });
                                setRestockAutoOff(true);
                              }
                            }}
                          />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={form.control}
                    name={`lines.${index}.vatSupplyType`}
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel className={lineLabelClass}>{t["forms.col.vat"]}</FormLabel>
                        {/* WQ1 (7.15): VAT per line is the line's supply type (5% standard, 0% otherwise). */}
                        <Select
                          value={
                            field.value ??
                            (Number(watchLines[index]?.vatRate) > 0
                              ? "standard_rated"
                              : "zero_rated")
                          }
                          onValueChange={(val) => {
                            field.onChange(val);
                            form.setValue(
                              `lines.${index}.vatRate`,
                              val === "standard_rated" ? 0.05 : 0,
                              { shouldDirty: true }
                            );
                          }}
                        >
                          <FormControl>
                            <SelectTrigger
                              aria-label={t["invoices.supplyType"]}
                              data-testid={`select-credit-line-vat-${index}`}
                            >
                              <SelectValue />
                            </SelectTrigger>
                          </FormControl>
                          <SelectContent>
                            {(
                              ["standard_rated", "zero_rated", "exempt", "out_of_scope"] as const
                            ).map((st) => (
                              <SelectItem key={st} value={st}>
                                {t[`invoices.supply.${st}`]}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </FormItem>
                    )}
                  />
                  <LineAmount label={t["forms.col.amount"]}>
                    <Money
                      amount={
                        previewCreditTotals([watchLines[index] as CreditFormLine], null).total
                      }
                      currency={documentCurrency}
                    />
                    {watchLines[index]?.discountType &&
                      watchLines[index]?.discountValue != null && (
                        <span
                          className="block text-xs text-muted-foreground"
                          data-testid={`credit-line-discount-${index}`}
                        >
                          {formatMessage(
                            t[
                              watchLines[index].discountType === "percent"
                                ? "invoices.credit.lineDiscountPercent"
                                : "invoices.credit.lineDiscountAmount"
                            ],
                            { value: watchLines[index].discountValue }
                          )}
                        </span>
                      )}
                  </LineAmount>
                </LineItem>
              ))}
            </LineItemList>
            {invoiceDiscount && (
              <p className="text-sm text-muted-foreground" data-testid="credit-invoice-discount">
                {formatMessage(t["invoices.credit.invoiceDiscountNote"], {
                  value:
                    invoiceDiscount.type === "percent"
                      ? `${invoiceDiscount.value}%`
                      : String(invoiceDiscount.value),
                })}
              </p>
            )}
            <FormTotals
              rows={[
                {
                  label: <T k="pages.subtotal" />,
                  value: <Money amount={subtotal} currency={documentCurrency} />,
                },
                ...(discountTotal > 0
                  ? [
                      {
                        label: t["invoices.credit.discounts"],
                        value: <Money amount={-discountTotal} currency={documentCurrency} />,
                      },
                    ]
                  : []),
                {
                  label: t["forms.col.vat"],
                  value: <Money amount={vatAmount} currency={documentCurrency} />,
                },
              ]}
              total={{
                label: <T k="pages.total2" />,
                value: <Money amount={total} currency={documentCurrency} />,
              }}
            />
          </FormSection>
          {createUnconfirmed.unconfirmed && (
            <UnconfirmedSaveNotice
              noun="creditNotes"
              confirmed={createUnconfirmed.confirmed}
              onConfirmedChange={createUnconfirmed.setConfirmed}
            />
          )}
        </form>
      </Form>
    </EditorShell>
  );

  if (editorOpen || editor) return creditNoteEditor;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow={t["screens.salesEyebrow"]}
        title={t.creditNotes}
        description={(t as any).creditNotesSubtitle ?? t["creditNotes.viewCreditNotesCreatedFrom"]}
        secondaryActions={
          <Button
            variant="outline"
            onClick={openNewCreditNote}
            data-testid="button-new-credit-note"
            {...gate("documents.write")}
          >
            <Plus aria-hidden />
            {t["screens.newCreditNote"]}
          </Button>
        }
        primaryAction={
          <Button
            asChild
            title={t["screens.creditNoteFromInvoiceHint"]}
            data-testid="button-create-from-invoice"
          >
            <Link href="/invoices">
              <T k="pages.createFromInvoice" />
            </Link>
          </Button>
        }
      />

      <DocumentSearchInput
        value={search}
        onChange={setSearch}
        placeholder={t["screens.searchCreditNotes"]}
        testId="input-search-credit-notes"
      />

      <DocumentListTable
        query={creditNotesQuery}
        matchCount={visibleCreditNotes.length}
        columnLabels={[t.date, t.total, t.status]}
        testId="credit-notes-table"
        noMatch={{
          icon: FileText,
          title: t["screens.noMatchingDocuments"],
          description: t["screens.noMatchingDocumentsBody"],
          testId: "empty-credit-notes-no-match",
        }}
        empty={{
          icon: FileText,
          title: t.noCreditNotesYet,
          description: t.creditNotesEmptyDesc,
          action: {
            label: t["pages.createFromInvoice"],
            href: "/invoices",
            permission: "documents.write",
          },
          testId: "empty-credit-notes",
        }}
      >
        <Table className="row-cards">
          <TableHeader>
            <TableRow>
              <TableHead>
                <T k="pages.number" />
              </TableHead>
              <TableHead className="w-full">
                <T k="pages.customer" />
              </TableHead>
              <TableHead>{t["screens.originalInvoice"]}</TableHead>
              <TableHead>{t.date}</TableHead>
              <TableHead data-numeric="">
                <T k="pages.total2" />
              </TableHead>
              <TableHead>
                <T k="pages.status" />
              </TableHead>
              <TableHead>
                <span className="sr-only">{t.actions}</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {visibleCreditNotes.map((creditNote) => (
              <TableRow key={creditNote.id}>
                <TableCell data-nowrap="" data-cell="meta" className="font-medium">
                  <MiddleTruncate text={String(creditNote.number ?? "")} />
                </TableCell>
                <TableCell data-truncate="" data-cell="title" dir="auto">
                  {creditNote.customerName}
                </TableCell>
                <TableCell data-nowrap="" className="text-muted-foreground">
                  <span dir="ltr" className="[unicode-bidi:isolate]">
                    {creditNote.invoiceNumber || "—"}
                  </span>
                </TableCell>
                <TableCell
                  data-nowrap=""
                  data-cell="meta"
                  data-keep=""
                  className="text-muted-foreground"
                >
                  {formatDate(creditNote.date, locale)}
                </TableCell>
                <MoneyCell
                  amount={Number(creditNote.total)}
                  currency={creditNote.currency || "AED"}
                  className="font-medium"
                  data-cell="amount"
                />
                <TableCell data-nowrap="" data-cell="status">
                  <StatusBadge status={creditNote.status} />
                </TableCell>
                <TableCell data-cell="actions">
                  <RowActions
                    collapseOnMobile
                    menu={
                      <>
                        {creditNote.status === "draft" && (
                          <DropdownMenuItem
                            onClick={() =>
                              lifecycleMutation.mutate({ id: creditNote.id, action: "issue" })
                            }
                            data-testid={`button-issue-credit-note-${creditNote.id}`}
                          >
                            <FileText aria-hidden />
                            {t["invoices.issueCreditNote"]}
                          </DropdownMenuItem>
                        )}
                        {creditNote.status === "issued" && (
                          <DropdownMenuItem
                            disabled={aspHeldIds.has(creditNote.id)}
                            title={
                              aspHeldIds.has(creditNote.id)
                                ? t["invoices.voidRequiresCreditNote"]
                                : undefined
                            }
                            onClick={() =>
                              lifecycleMutation.mutate({ id: creditNote.id, action: "void" })
                            }
                            data-testid={`button-void-credit-note-${creditNote.id}`}
                          >
                            <Ban aria-hidden />
                            {t["invoices.voidCreditNote"]}
                          </DropdownMenuItem>
                        )}
                        {creditNote.status === "draft" && (
                          <DropdownMenuItem
                            className="text-destructive focus:text-destructive"
                            onClick={() =>
                              lifecycleMutation.mutate({ id: creditNote.id, action: "delete" })
                            }
                          >
                            <Trash2 aria-hidden />
                            <T k="pages.delete" />
                          </DropdownMenuItem>
                        )}
                      </>
                    }
                  >
                    <RowActionButton
                      label={t["pages.downloadPdf"]}
                      icon={Download}
                      onClick={() =>
                        window.open(`/api/credit-notes/${creditNote.id}/pdf`, "_blank")
                      }
                    />
                  </RowActions>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </DocumentListTable>
    </div>
  );
}
