import { uaeToday } from "@shared/uae-date";
import { useId, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useLocation } from "wouter";
import { ChevronDown, Plus, Trash2 } from "lucide-react";
import { EditorShell } from "@/components/ui/editor-shell";
import { FormSection } from "@/components/ui/form-layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { DatePicker } from "@/components/ui/date-picker";
import { Money } from "@/components/ui/money";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ErrorState } from "@/components/ui/error-state";
import { useToast } from "@/hooks/use-toast";
import { useSubmitGate } from "@/hooks/use-submit-gate";
import { useUnconfirmedSave } from "@/hooks/use-unconfirmed-save";
import { UnconfirmedSaveNotice } from "@/components/UnconfirmedSaveNotice";
import { clearUnconfirmedSave, isNoAnswerError } from "@/lib/submit-guard";
import {
  isRequestKeyRefusal,
  keyedRequest,
  releaseRequestKey,
  takeReplayed,
} from "@/lib/request-key";
import { RequestKeyRefusedNotice } from "@/components/RequestKeyRefusedNotice";
import { useRequestKeyScope } from "@/hooks/use-request-key-scope";
import { useDefaultCompany } from "@/hooks/useDefaultCompany";
import { useCompanyPermission } from "@/hooks/useCompanyPermission";
import { formatMessage, useTranslation } from "@/lib/i18n";
import { queryClient } from "@/lib/queryClient";
import { accountDisplayName } from "@/lib/account-name";
import {
  defaultPaymentAccountId,
  postablePaymentAccounts,
  type BankAccountLike,
} from "@/lib/payment-accounts";
import { computeInvoiceFormTotals, lineVatRate } from "@/lib/invoice-totals";
import { isVatRegisteredCompany } from "@/lib/invoice-defaults";
import { cn } from "@/lib/utils";
import { UAE_STANDARD_VAT_RATE } from "@shared/vat-classification";

const SUPPLY_TYPES = ["standard_rated", "zero_rated", "exempt", "out_of_scope"] as const;
type SupplyType = (typeof SUPPLY_TYPES)[number];
const EMIRATES = [
  "abu_dhabi",
  "dubai",
  "sharjah",
  "ajman",
  "umm_al_quwain",
  "ras_al_khaimah",
  "fujairah",
] as const;

interface CashLine {
  description: string;
  quantity: string;
  unitPrice: string;
  vatSupplyType: SupplyType;
}

const NO_CONTACT = "__none__";
const BUYER_TYPES = ["consumer", "business", "government"] as const;

/**
 * WQ1 (7.7): a sale paid on the spot. The customer is optional (a walk-in customer is "Cash
 * customer"); the cash or bank account the money went into is required. The server creates
 * the invoice, posts its revenue and records the payment in one transaction.
 */
export default function CashSale() {
  // "Start a new one" remounts the form: every field, the notice and the save key start fresh.
  const [attempt, setAttempt] = useState(0);
  return <CashSaleForm key={attempt} onStartNew={() => setAttempt((n) => n + 1)} />;
}

function CashSaleForm({ onStartNew }: { onStartNew: () => void }) {
  const { t, locale } = useTranslation();
  const { toast } = useToast();
  const [, navigate] = useLocation();
  const { company, companyId } = useDefaultCompany();
  const { can, gate } = useCompanyPermission();
  const vatRegistered = isVatRegisteredCompany(company);
  const standardRate = UAE_STANDARD_VAT_RATE;
  const blank = (): CashLine => ({
    description: "",
    quantity: "1",
    unitPrice: "",
    vatSupplyType: vatRegistered ? "standard_rated" : "out_of_scope",
  });

  const { data: contacts = [] } = useQuery<
    Array<{ id: string; name: string; emirate?: string | null }>
  >({
    queryKey: ["/api/companies", companyId, "customer-contacts"],
    enabled: !!companyId,
  });
  const {
    data: accounts = [],
    isLoading: accountsLoading,
    isLoadingError: accountsFailed,
    refetch: refetchAccounts,
  } = useQuery<any[]>({
    queryKey: ["/api/companies", companyId, "accounts"],
    enabled: !!companyId,
  });
  const { data: bankAccounts = [] } = useQuery<BankAccountLike[]>({
    queryKey: ["/api/companies", companyId, "bank-accounts"],
    enabled: !!companyId,
  });
  const paymentAccounts = postablePaymentAccounts(accounts);
  // CASH-SERIES: the number comes from the cash sale series (Settings › Numbering), not the
  // tax-invoice series; the server allocates it on save, so this is the next one, not a hold.
  const numberingKey = ["/api/companies", companyId, "numbering"];
  const { data: numbering } = useQuery<{
    numbering: Array<{ docType: string; nextFormatted: string }>;
  }>({ queryKey: numberingKey, enabled: !!companyId });
  const nextNumber = numbering?.numbering.find((n) => n.docType === "cash_sale")?.nextFormatted;

  const [contactId, setContactId] = useState(NO_CONTACT);
  const [buyerType, setBuyerType] = useState<(typeof BUYER_TYPES)[number] | "unknown">("unknown");
  const [customerName, setCustomerName] = useState("");
  const [pickedAccountId, setAccountId] = useState("");
  // The primary bank (or cash) account until one is picked.
  const accountId =
    pickedAccountId || defaultPaymentAccountId(accounts, bankAccounts, { method: "cash" });
  const [date, setDate] = useState(() => uaeToday());
  const [emirate, setEmirate] = useState<string>(
    (company as { emirate?: string | null } | undefined)?.emirate ?? ""
  );
  const [notes, setNotes] = useState("");
  const [reference, setReference] = useState("");
  const [moreOpen, setMoreOpen] = useState(false);
  const moreOptionsId = useId();
  const [lines, setLines] = useState<CashLine[]>(() => [blank()]);

  const totals = computeInvoiceFormTotals(
    lines.map((l) => ({
      quantity: Number(l.quantity) || 0,
      unitPrice: Number(l.unitPrice) || 0,
      vatSupplyType: l.vatSupplyType,
      discountPercent: 0,
    })),
    standardRate
  );
  const linesValid =
    lines.length > 0 &&
    lines.every((l) => l.description.trim() && Number(l.quantity) > 0 && Number(l.unitPrice) > 0);
  const needsPlace = vatRegistered && lines.some((l) => l.vatSupplyType === "standard_rated");

  const setLine = (i: number, patch: Partial<CashLine>) =>
    setLines(lines.map((l, j) => (j === i ? { ...l, ...patch } : l)));

  const submitGate = useSubmitGate();
  const unconfirmed = useUnconfirmedSave(`cash-sale:${companyId ?? "default"}`);
  const requestScope = `cash-sale:${companyId ?? "default"}`;
  useRequestKeyScope(requestScope);

  const [refusal, setRefusal] = useState<string | null>(null);
  const startNew = () => {
    clearUnconfirmedSave(`cash-sale:${companyId ?? "default"}`);
    releaseRequestKey(requestScope);
    onStartNew();
  };

  const record = useMutation({
    networkMode: "always",
    mutationFn: () =>
      keyedRequest(
        "POST",
        `/api/companies/${companyId}/cash-sales`,
        {
          ...(contactId !== NO_CONTACT
            ? { contactId }
            : { customerName: customerName.trim() || t["invoices.cashSale.cashCustomer"] }),
          date,
          ...(buyerType === "unknown" ? {} : { buyerType }),
          paymentAccountId: accountId,
          ...(emirate ? { placeOfSupplyEmirate: emirate } : {}),
          ...(notes.trim() ? { notes: notes.trim() } : {}),
          ...(reference.trim() ? { reference: reference.trim() } : {}),
          lines: lines.map((l) => ({
            description: l.description.trim(),
            quantity: Number(l.quantity),
            unitPrice: Math.round(Number(l.unitPrice) * 100) / 100,
            vatRate: lineVatRate(l.vatSupplyType, standardRate),
            vatSupplyType: l.vatSupplyType,
          })),
        },
        requestScope
      ),
    onSuccess: (inv: { number: string }) => {
      const alreadySaved = takeReplayed(requestScope);
      releaseRequestKey(requestScope);
      unconfirmed.settled();
      void queryClient.invalidateQueries({ queryKey: ["/api/companies", companyId, "invoices"] });
      void queryClient.invalidateQueries({ queryKey: numberingKey });
      toast(
        alreadySaved
          ? { title: t["forms.requestKey.alreadySaved"] }
          : {
              title: t["invoices.cashSale.recorded"],
              description: formatMessage(t["invoices.cashSale.recordedBody"], {
                number: inv.number,
              }),
            }
      );
      navigate("/invoices");
    },
    onError: (error: Error) => {
      if (isRequestKeyRefusal(error)) {
        setRefusal(error.message);
        return;
      }
      if (isNoAnswerError(error)) {
        unconfirmed.markNoAnswer();
        void queryClient.invalidateQueries({ queryKey: ["/api/companies", companyId, "invoices"] });
        void queryClient.invalidateQueries({ queryKey: numberingKey });
        return;
      }
      toast({
        variant: "destructive",
        title: t["invoices.cashSale.failed"],
        description: error?.message,
      });
    },
  });

  const handleRecord = () => {
    if (!unconfirmed.canSubmit || !submitGate.begin()) return;
    unconfirmed.setConfirmed(false);
    record.mutate(undefined, { onSettled: () => submitGate.end() });
  };

  const canSubmit =
    linesValid &&
    !!accountId &&
    (!needsPlace || !!emirate) &&
    can("ledger.post") &&
    !record.isPending &&
    unconfirmed.canSubmit;

  const accountBlocker = accountsLoading
    ? t["invoices.cashSale.loadingAccounts"]
    : accountsFailed
      ? t["invoices.cashSale.accountsFailed"]
      : paymentAccounts.length === 0
        ? t["invoices.noCashBankAccounts"]
        : t["invoices.receive.chooseAccount"];
  const blocker = record.isPending
    ? null
    : (gate("ledger.post").title ??
      (!accountId
        ? accountBlocker
        : needsPlace && !emirate
          ? t["invoices.checks.placeOfSupply"]
          : !linesValid
            ? t["invoices.cashSale.linesIncomplete"]
            : null));

  return (
    <EditorShell
      testId="cash-sale-page"
      backHref="/invoices"
      backLabel={t["invoices.editor.back"]}
      eyebrow={t["invoices.receive.eyebrow"]}
      title={t["invoices.cashSale.title"]}
      description={
        <>
          <p>{t["invoices.cashSale.desc"]}</p>
          <p className="mt-1 text-small text-muted-foreground" data-testid="cash-sale-number">
            {t["invoices.cashSale.number"]}{" "}
            <span
              dir="ltr"
              className="font-medium tabular-nums [unicode-bidi:isolate]"
              data-testid="cash-sale-next-number"
            >
              {nextNumber ?? "—"}
            </span>
            {" · "}
            <Link
              href="/settings/numbering"
              className="underline underline-offset-2 hover:text-foreground"
            >
              {t["invoices.cashSale.numberSettings"]}
            </Link>
          </p>
        </>
      }
      footerSummary={
        <span className="flex flex-wrap items-baseline gap-x-2" data-testid="editor-total">
          <span>{t["invoices.editor.total"]}</span>
          <Money
            amount={totals.total}
            currency={(company as { baseCurrency?: string } | undefined)?.baseCurrency || "AED"}
            className="text-h3 font-semibold text-foreground"
          />
        </span>
      }
      footer={
        <>
          <p
            id="cash-sale-blocker"
            role="status"
            className="max-w-xs text-small text-muted-foreground empty:absolute"
            data-testid="cash-sale-blocker"
          >
            {blocker}
          </p>
          <Button type="button" variant="ghost" onClick={() => navigate("/invoices")}>
            {t["invoices.receive.cancel"]}
          </Button>
          <Button
            type="button"
            disabled={!canSubmit}
            aria-describedby="cash-sale-blocker"
            onClick={handleRecord}
            data-testid="button-record-cash-sale"
          >
            {record.isPending ? t["forms.saving"] : t["invoices.cashSale.submit"]}
          </Button>
        </>
      }
    >
      <FormSection title={t["invoices.cashSale.section.sale"]}>
        <div className="grid grid-cols-1 gap-x-6 gap-y-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="cash-customer">{t["invoices.cashSale.customer"]}</Label>
            <Select
              value={contactId}
              onValueChange={(v) => {
                setContactId(v);
                const c = contacts.find((x) => x.id === v);
                if (c?.emirate) setEmirate(c.emirate);
              }}
            >
              <SelectTrigger id="cash-customer" data-testid="select-cash-customer">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NO_CONTACT}>{t["invoices.cashSale.walkIn"]}</SelectItem>
                {contacts.map((c) => (
                  <SelectItem key={c.id} value={c.id}>
                    {c.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {contactId === NO_CONTACT && (
            <div className="space-y-2">
              <Label htmlFor="cash-customer-name">{t["invoices.cashSale.customerName"]}</Label>
              <Input
                id="cash-customer-name"
                dir="auto"
                value={customerName}
                placeholder={t["invoices.cashSale.cashCustomer"]}
                onChange={(e) => setCustomerName(e.target.value)}
              />
            </div>
          )}
          <div className="space-y-2">
            <Label htmlFor="cash-buyer-type">{t["invoices.cashSale.buyerType"]}</Label>
            <Select
              value={buyerType}
              onValueChange={(value: typeof buyerType) => setBuyerType(value)}
            >
              <SelectTrigger id="cash-buyer-type" data-testid="select-cash-buyer-type">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="unknown">{t["invoices.cashSale.buyerType.unknown"]}</SelectItem>
                {BUYER_TYPES.map((type) => (
                  <SelectItem key={type} value={type}>
                    {t[`invoices.cashSale.buyerType.${type}`]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-2">
            <Label htmlFor="cash-account">{t["invoices.cashSale.paidInto"]}</Label>
            <Select
              value={accountId}
              onValueChange={setAccountId}
              disabled={paymentAccounts.length === 0}
            >
              <SelectTrigger id="cash-account" data-testid="select-cash-account">
                <SelectValue
                  placeholder={
                    accountsLoading
                      ? t["components.ui.loading"]
                      : t["invoices.receive.chooseAccount"]
                  }
                />
              </SelectTrigger>
              <SelectContent>
                {paymentAccounts.map((a) => (
                  <SelectItem key={a.id} value={a.id}>
                    {a.code} · {accountDisplayName(a, locale)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {accountsFailed ? (
              <ErrorState compact onRetry={() => void refetchAccounts()} />
            ) : !accountsLoading && paymentAccounts.length === 0 ? (
              <p className="text-small text-muted-foreground">{t["invoices.noCashBankAccounts"]}</p>
            ) : null}
          </div>
          <div className="space-y-2">
            <Label htmlFor="cash-date">{t["invoices.receive.date"]}</Label>
            <DatePicker id="cash-date" value={date} onChange={(d) => d && setDate(d)} />
          </div>
          <div className="space-y-2">
            <Label htmlFor="cash-emirate">{t["invoices.placeOfSupply"]}</Label>
            <Select value={emirate} onValueChange={setEmirate}>
              <SelectTrigger id="cash-emirate" data-testid="select-cash-emirate">
                <SelectValue placeholder={t["invoices.placeOfSupplyDefault"]} />
              </SelectTrigger>
              <SelectContent>
                {EMIRATES.map((e) => (
                  <SelectItem key={e} value={e}>
                    {t[`invoices.emirate.${e}`]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
      </FormSection>

      <FormSection
        title={t["invoices.cashSale.section.lines"]}
        actions={
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setLines([...lines, blank()])}
            data-testid="button-cash-add-line"
          >
            <Plus className="h-4 w-4" aria-hidden />
            {t.addLine}
          </Button>
        }
      >
        <ol className="divide-y divide-border rounded-lg bg-surface-sunken/60 px-3">
          {lines.map((line, i) => (
            <li key={i} className="space-y-3 py-3">
              <div className="flex items-start gap-2">
                <Input
                  dir="auto"
                  value={line.description}
                  placeholder={t.description}
                  aria-label={formatMessage(t["forms.lineDescription"], { n: i + 1 })}
                  onChange={(e) => setLine(i, { description: e.target.value })}
                  data-testid={`input-cash-line-description-${i}`}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="shrink-0 text-muted-foreground hover:text-danger"
                  disabled={lines.length <= 1}
                  aria-label={formatMessage(t["forms.removeLine"], { n: i + 1 })}
                  onClick={() => setLines(lines.filter((_, j) => j !== i))}
                >
                  <Trash2 className="h-4 w-4" aria-hidden />
                </Button>
              </div>
              <div className="mobile-keep-cols grid grid-cols-2 gap-3 sm:grid-cols-[6rem_8rem_minmax(0,1fr)_auto]">
                <Input
                  type="number"
                  step="0.01"
                  min={0}
                  value={line.quantity}
                  aria-label={t["forms.col.qty"]}
                  onChange={(e) => setLine(i, { quantity: e.target.value })}
                  data-testid={`input-cash-line-quantity-${i}`}
                />
                <Input
                  type="number"
                  step="0.01"
                  min={0}
                  value={line.unitPrice}
                  aria-label={t["forms.col.unitPrice"]}
                  placeholder={t["forms.col.unitPrice"]}
                  onChange={(e) => setLine(i, { unitPrice: e.target.value })}
                  data-testid={`input-cash-line-price-${i}`}
                />
                <Select
                  value={line.vatSupplyType}
                  onValueChange={(v) => setLine(i, { vatSupplyType: v as SupplyType })}
                >
                  <SelectTrigger
                    className="col-span-2 sm:col-span-1"
                    aria-label={t["invoices.supplyType"]}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {SUPPLY_TYPES.map((st) => (
                      <SelectItem key={st} value={st}>
                        {t[`invoices.supply.${st}`]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <span className="flex h-9 items-center justify-end text-sm font-medium">
                  <Money amount={totals.lines[i]?.lineTotal ?? 0} />
                </span>
              </div>
            </li>
          ))}
        </ol>
        <div className="mt-3 space-y-1 text-small">
          <div className="flex justify-between">
            <span className="text-muted-foreground">{t["invoices.cashSale.subtotal"]}</span>
            <Money amount={totals.subtotal} />
          </div>
          <div className="flex justify-between">
            <span className="text-muted-foreground">{t["invoices.cashSale.vat"]}</span>
            <Money amount={totals.vatAmount} />
          </div>
        </div>
      </FormSection>

      <FormSection>
        <button
          type="button"
          className="flex min-h-11 w-full items-center justify-between gap-2 rounded-md py-1 text-start text-small font-medium text-foreground transition-colors duration-fast hover:text-foreground/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-9"
          aria-expanded={moreOpen}
          aria-controls={moreOptionsId}
          onClick={() => setMoreOpen((open) => !open)}
          data-testid="button-cash-sale-more-options"
        >
          <span>{t["invoices.cashSale.moreOptions"]}</span>
          <ChevronDown
            className={cn(
              "h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-fast",
              moreOpen && "rotate-180"
            )}
            aria-hidden
          />
        </button>
        <div
          id={moreOptionsId}
          hidden={!moreOpen}
          className={cn("grid grid-cols-1 gap-x-6 gap-y-4 sm:grid-cols-2", !moreOpen && "hidden")}
          data-testid="cash-sale-more-options"
        >
          <div className="space-y-2">
            <Label htmlFor="cash-reference">{t["invoices.receive.reference"]}</Label>
            <Input
              id="cash-reference"
              dir="auto"
              value={reference}
              onChange={(e) => setReference(e.target.value)}
            />
          </div>
          <div className="space-y-2 sm:col-span-2">
            <Label htmlFor="cash-notes">{t["invoices.notes.label"]}</Label>
            <Textarea
              id="cash-notes"
              dir="auto"
              rows={3}
              maxLength={4000}
              value={notes}
              placeholder={t["invoices.notes.placeholder"]}
              onChange={(e) => setNotes(e.target.value)}
            />
          </div>
        </div>
      </FormSection>
      {refusal && <RequestKeyRefusedNotice message={refusal} onStartNew={startNew} />}
      {unconfirmed.unconfirmed && (
        <UnconfirmedSaveNotice
          noun="sales"
          confirmed={unconfirmed.confirmed}
          onConfirmedChange={unconfirmed.setConfirmed}
        />
      )}
    </EditorShell>
  );
}
