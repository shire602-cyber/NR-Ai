/**
 * T-421: matching a bank line to a single invoice or bill, including a document in a foreign
 * currency. A base-currency bank line against a foreign document needs the document-currency
 * amount and the rate (T-419): the cash leg (amount x rate) must equal the bank line exactly, or
 * the server refuses with BANK_MATCH_AMOUNT_MISMATCH. This panel shows that preview and keeps
 * Match disabled until it holds. Split matching never offers foreign documents.
 */
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { useTranslation, formatMessage } from "@/lib/i18n";
import { apiRequest, queryClient } from "@/lib/queryClient";
import {
  cashLegFils,
  defaultForeignAmount,
  fmt,
  isForeignDocument,
  matchErrorText,
  num,
  toFilsLocal,
  toMatchDocuments,
  type MatchDocument,
} from "./foreign-match-logic";

export function ForeignDocMatch({
  companyId,
  transactionId,
  lineAmount,
  lineCurrency,
  doc,
  canSubmit,
  onDone,
  initialAmount,
}: {
  companyId: string;
  transactionId: string;
  /** The bank line amount (signed) in the line currency. */
  lineAmount: number;
  lineCurrency: string;
  doc: MatchDocument;
  /** T-458: prefill the document-currency amount (an auto-reconcile suggestion's open amount). */
  initialAmount?: string;
  canSubmit: () => boolean;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const tr = (k: string) => t[k] ?? k;
  const { toast } = useToast();
  const lineFils = Math.round(Math.abs(lineAmount) * 100);
  const foreign = isForeignDocument(doc.currency, lineCurrency);
  const [amount, setAmount] = useState(
    () => initialAmount ?? (foreign ? defaultForeignAmount(doc, lineFils) : "")
  );
  const [rate, setRate] = useState(String(doc.rate));

  const amountFils = toFilsLocal(amount);
  const rateNum = num(rate);
  const cashFils = foreign && rateNum > 0 ? cashLegFils(doc.type, amountFils, rateNum) : 0;
  const amountValid = amountFils > 0 && amountFils <= Math.round(doc.openBalance * 100);
  const exact = cashFils === lineFils;
  const blocked = foreign && (!amountValid || rateNum <= 0 || !exact);

  const mutation = useMutation({
    mutationFn: () =>
      apiRequest("POST", `/api/companies/${companyId}/bank-statements/${transactionId}/match`, {
        matchedType: doc.type,
        matchedId: doc.id,
        ...(foreign ? { amount: fmt(amountFils), exchangeRate: rateNum } : {}),
      }),
    onSuccess: () => {
      toast({ title: tr("banking.line.matched") });
      queryClient.invalidateQueries({ queryKey: ["/api/companies", companyId, "bank-statements"] });
      queryClient.invalidateQueries({ queryKey: ["/api/companies", companyId, "invoices"] });
      onDone();
    },
    onError: (error) =>
      toast({
        variant: "destructive",
        title: tr("banking.common.error"),
        description: matchErrorText(error, tr),
      }),
  });

  return (
    <div className="space-y-3" data-testid="foreign-doc-match">
      {foreign && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <Label htmlFor="foreign-amount">
              {formatMessage(tr("banking.match.docAmount"), { currency: doc.currency })}
            </Label>
            <Input
              id="foreign-amount"
              inputMode="decimal"
              dir="ltr"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              data-testid="input-foreign-amount"
            />
            <p className="mt-1 text-xs text-muted-foreground">
              {formatMessage(tr("banking.match.openBalance"), {
                amount: `${doc.currency} ${doc.openBalance.toFixed(2)}`,
              })}
            </p>
          </div>
          <div>
            <Label htmlFor="foreign-rate">
              {formatMessage(tr("banking.match.rate"), {
                from: doc.currency,
                to: lineCurrency,
              })}
            </Label>
            <Input
              id="foreign-rate"
              inputMode="decimal"
              dir="ltr"
              value={rate}
              onChange={(e) => setRate(e.target.value)}
              data-testid="input-foreign-rate"
            />
          </div>
          <div
            className="sm:col-span-2 rounded-md border bg-muted/30 p-3 text-sm space-y-1"
            data-testid="foreign-preview"
          >
            <p>
              {tr("banking.match.cashLeg")}:{" "}
              <bdi dir="ltr" data-testid="foreign-cash-leg">
                {lineCurrency} {fmt(cashFils)}
              </bdi>
            </p>
            <p>
              {tr("banking.match.bankLine")}:{" "}
              <bdi dir="ltr" data-testid="foreign-bank-line">
                {lineCurrency} {fmt(lineFils)}
              </bdi>
            </p>
            {blocked && (
              <p role="alert" className="text-destructive" data-testid="foreign-blocked-reason">
                {!amountValid
                  ? tr("banking.match.amountInvalid")
                  : rateNum <= 0
                    ? tr("banking.match.rateInvalid")
                    : tr("banking.match.mismatch")}{" "}
                {tr("banking.match.workaround")}
              </p>
            )}
          </div>
        </div>
      )}
      <div className="flex justify-end">
        <Button
          size="sm"
          disabled={blocked || mutation.isPending}
          data-testid="button-match-document"
          onClick={() => {
            if (!canSubmit()) return;
            mutation.mutate();
          }}
        >
          {tr("banking.match.apply")}
        </Button>
      </div>
    </div>
  );
}

/** Picks one open invoice (money in) or bill (money out) for the line and matches it. */
export function DocumentMatchPanel({
  companyId,
  transactionId,
  lineAmount,
  lineCurrency,
  canSubmit,
  onDone,
}: {
  companyId: string;
  transactionId: string;
  lineAmount: number;
  lineCurrency: string;
  canSubmit: () => boolean;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const tr = (k: string) => t[k] ?? k;
  const inflow = lineAmount > 0;
  const type = inflow ? "invoice" : "bill";
  const [docId, setDocId] = useState("");
  const { data, isLoading } = useQuery<Array<Record<string, unknown>>>({
    queryKey: ["/api/companies", companyId, inflow ? "invoices" : "bills", "bank-match"],
    queryFn: () =>
      apiRequest(
        "GET",
        inflow
          ? `/api/companies/${companyId}/invoices?all=true`
          : `/api/companies/${companyId}/bills`
      ),
  });
  const docs = toMatchDocuments(type, data);
  const doc = docs.find((d) => d.id === docId);

  return (
    <div className="space-y-3">
      <Label>{tr("banking.line.document")}</Label>
      <Select value={docId} onValueChange={setDocId}>
        <SelectTrigger data-testid="select-match-document">
          <SelectValue
            placeholder={isLoading ? tr("banking.common.loading") : tr("banking.line.document")}
          />
        </SelectTrigger>
        <SelectContent>
          {docs.map((d) => (
            <SelectItem key={d.id} value={d.id}>
              {d.number} {d.party} {d.currency} {d.openBalance.toFixed(2)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {doc && (
        <ForeignDocMatch
          key={doc.id}
          companyId={companyId}
          transactionId={transactionId}
          lineAmount={lineAmount}
          lineCurrency={lineCurrency}
          doc={doc}
          canSubmit={canSubmit}
          onDone={onDone}
        />
      )}
    </div>
  );
}
