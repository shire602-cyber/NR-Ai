import { useEffect, useMemo, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { ArrowRight, Check, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { Money } from "@/components/ui/money";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusBadge, type StatusTone } from "@/components/ui/status-badge";
import { useToast } from "@/hooks/use-toast";
import { useCompanyPermission } from "@/hooks/useCompanyPermission";
import { useDefaultCompany } from "@/hooks/useDefaultCompany";
import { formatDate } from "@/lib/format-date";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { formatMessage, translateNow, useTranslation } from "@/lib/i18n";
import { translateMatchReasons } from "./auto-reconcile-match-reasons";
import { hasBankRowWriteInFlight } from "./bank-row-writes";
import {
  ForeignSuggestionMatchDialog,
  MatchWithRateButton,
} from "./bank-reconciliation/ForeignSuggestionMatch";
import { canMatchWithRate } from "./bank-reconciliation/foreign-match-logic";

/**
 * Bank reconciliation → Suggestions (spec 3.9; the former /auto-reconcile page). "Find matches"
 * asks the server for candidate matches; each suggestion is accepted or skipped one by one, or
 * all confident ones at once. Accepting uses the same apply endpoint as before, so the ledger
 * and reconciliation state change exactly as they did.
 */

interface ReconcileMatch {
  bankTransactionId: string;
  matchedType: "journal_entry" | "invoice" | "receipt" | "bill";
  matchedId: string;
  confidence: number;
  matchReason: string;
  bankDescription?: string;
  bankAmount?: number;
  bankDate?: string;
  matchedDescription?: string;
  matchedAmount?: number;
  matchedDate?: string;
  /** T-429: a foreign-currency document offered to a base-currency line; never applied here. */
  foreignDocument?: boolean;
  requiresRate?: boolean;
  documentCurrency?: string;
  documentOpenAmount?: number;
  documentBookingRate?: number;
}

interface AutoReconcileResult {
  matches: ReconcileMatch[];
  autoMatchedCount: number;
  manualReviewCount: number;
  totalUnreconciled: number;
}

interface ApplyResponse {
  message?: string;
  applied?: number;
  skipped?: number;
  errors?: string[];
  results?: Array<{ status: string; code?: string }>;
}

/** Up to three distinct, localized failure reasons; a code without a catalog string is generic. */
function applyErrorReasons(results: ApplyResponse["results"], tt: Record<string, string>) {
  const out = new Set<string>();
  for (const r of results ?? []) {
    if (r.status !== "error") continue;
    out.add(
      (r.code && tt[`banking.rules.applyError.${r.code}`]) || tt["banking.rules.applyError.generic"]
    );
  }
  return Array.from(out).slice(0, 3);
}

/** At or above this confidence a suggestion counts as confident. */
const CONFIDENT = 75;

/** A flagged foreign document needs an amount and rate, so it is never confident or acceptable here. */
const isConfident = (m: ReconcileMatch) => m.confidence >= CONFIDENT && !m.foreignDocument;

function confidenceTone(confidence: number): StatusTone {
  if (confidence >= CONFIDENT) return "success";
  if (confidence >= 60) return "warning";
  return "neutral";
}

export function MatchSuggestions({
  companyId,
  scanRequest,
  onSuggestedCount,
}: {
  companyId?: string;
  /** Incremented by the page's "Find matches" button; each change runs a new search. */
  scanRequest: number;
  /** E3 (J1-r3): told how many bank lines have a suggested match after each search. */
  onSuggestedCount?: (count: number) => void;
}) {
  const { t, locale } = useTranslation();
  const tt = t as Record<string, string>;
  const { toast } = useToast();
  // Server: POST /auto-reconcile/apply requires ledger.post (it posts matches to the ledger).
  const { gate, can } = useCompanyPermission();
  const [result, setResult] = useState<AutoReconcileResult | null>(null);
  const [skipped, setSkipped] = useState<Set<string>>(new Set());
  // T-458: the flagged suggestion being matched with a rate in the single-document dialog.
  const [rateMatch, setRateMatch] = useState<ReconcileMatch | null>(null);
  const { company } = useDefaultCompany();
  const baseCurrency = (company as { baseCurrency?: string } | null)?.baseCurrency || "AED";

  const scan = useMutation({
    mutationFn: async () => apiRequest("POST", `/api/companies/${companyId}/auto-reconcile`),
    onSuccess: (data: AutoReconcileResult) => {
      setResult(data);
      setSkipped(new Set());
    },
    onError: (error: Error) =>
      toast({
        title: translateNow("toasts.scanFailed"),
        description: error?.message,
        variant: "destructive",
      }),
  });

  const apply = useMutation({
    mutationFn: async (matches: ReconcileMatch[]) =>
      apiRequest("POST", `/api/companies/${companyId}/auto-reconcile/apply`, {
        matches: matches.map((m) => ({
          bankTransactionId: m.bankTransactionId,
          matchedType: m.matchedType,
          matchedId: m.matchedId,
        })),
      }),
    onSuccess: (data: ApplyResponse) => {
      // Failed or skipped lines are reported, never counted as reconciled. The server's English
      // message and error strings carry raw bank-transaction ids, so the toast is built from the
      // counts and the error codes instead.
      const errorCount = data.errors?.length ?? 0;
      const reasons = applyErrorReasons(data.results, tt);
      toast({
        title: translateNow("toasts.reconciliationApplied"),
        description: [
          formatMessage(tt["banking.rules.applySummary"], {
            applied: data.applied ?? 0,
            skipped: data.skipped ?? 0,
            errors: errorCount,
          }),
          ...(errorCount > 0 && reasons.length === 0
            ? [tt["banking.rules.applyError.generic"]]
            : reasons),
        ].join(" · "),
        variant: errorCount > 0 ? "destructive" : undefined,
      });
      queryClient.invalidateQueries({ queryKey: ["/api/companies", companyId, "bank-statements"] });
      scan.mutate();
    },
    onError: (error: Error) =>
      toast({
        title: translateNow("toasts.applyFailed"),
        description: error?.message,
        variant: "destructive",
      }),
  });

  // Checked at submit, not at render: a scan can already see a line the server has unmatched
  // while the Unmatch response is still outstanding. Other lines in the batch still apply.
  const submitApply = (matches: ReconcileMatch[]) => {
    const eligible = matches.filter(
      (m) => !hasBankRowWriteInFlight(companyId, m.bankTransactionId)
    );
    if (eligible.length > 0 && can("ledger.post")) apply.mutate(eligible);
  };

  useEffect(() => {
    if (scanRequest > 0 && companyId) scan.mutate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scanRequest, companyId]);

  const open = useMemo(
    () => (result?.matches ?? []).filter((m) => !skipped.has(m.bankTransactionId)),
    [result, skipped]
  );
  // E3 (J1-r3): the page summary counts the lines with a suggestion from this same search.
  useEffect(() => {
    if (result) onSuggestedCount?.(new Set(open.map((m) => m.bankTransactionId)).size);
  }, [result, open, onSuggestedCount]);
  const confident = open.filter(isConfident);
  const reasons = (raw: string) => translateMatchReasons(raw, tt);

  if (scan.isPending && !result) {
    return (
      <Card className="space-y-2 p-5">
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-16 w-full" />
        ))}
      </Card>
    );
  }

  if (!result) {
    return (
      <Card>
        <EmptyState
          size="md"
          title={tt["banking.suggest.readyTitle"]}
          description={tt["banking.suggest.readyBody"]}
          action={{
            label: tt["banking.suggest.find"],
            onClick: () => scan.mutate(),
            testId: "button-find-matches-empty",
            // POST /auto-reconcile has no policy rule, so the default documents.write applies.
            permission: "documents.write",
          }}
        />
      </Card>
    );
  }

  if (open.length === 0) {
    return (
      <Card>
        <EmptyState
          size="md"
          title={
            result.totalUnreconciled === 0
              ? tt["banking.suggest.allDoneTitle"]
              : tt["banking.suggest.noneTitle"]
          }
          description={
            result.totalUnreconciled === 0
              ? tt["banking.suggest.allDoneBody"]
              : formatMessage(tt["banking.suggest.noneBody"], {
                  count: result.totalUnreconciled,
                })
          }
        />
      </Card>
    );
  }

  const side = (description?: string, date?: string, amount?: number, typeLabel?: string) => (
    <div className="min-w-0">
      {typeLabel && <div className="text-caption text-muted-foreground">{typeLabel}</div>}
      <div dir="auto" className="truncate text-small font-medium text-foreground">
        {description || "—"}
      </div>
      <div className="flex flex-wrap items-center gap-x-2 text-caption text-muted-foreground">
        {date && <span className="tabular-nums">{formatDate(date, locale)}</span>}
        {amount != null && <Money amount={amount} tone="auto" />}
      </div>
    </div>
  );

  return (
    <Card className="overflow-hidden" data-testid="match-suggestions">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-3">
        <p className="text-small text-muted-foreground">
          {formatMessage(tt["banking.suggest.summary"], {
            count: open.length,
            confident: confident.length,
          })}
        </p>
        <Button
          size="sm"
          variant="outline"
          disabled={confident.length === 0 || apply.isPending}
          {...gate("ledger.post")}
          onClick={() => submitApply(confident)}
          data-testid="button-accept-confident"
        >
          {apply.isPending ? (
            <Loader2 className="animate-spin" aria-hidden />
          ) : (
            <Check aria-hidden />
          )}
          {formatMessage(tt["banking.suggest.acceptConfident"], { count: confident.length })}
        </Button>
      </div>
      <ul className="divide-hairline">
        {open.map((match) => (
          <li
            key={match.bankTransactionId}
            className="grid gap-3 px-5 py-4 md:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)_auto] md:items-center"
            data-testid={`suggestion-${match.bankTransactionId}`}
          >
            {side(match.bankDescription, match.bankDate, match.bankAmount)}
            <ArrowRight
              className="hidden h-4 w-4 text-muted-foreground rtl:rotate-180 md:block"
              aria-hidden
            />
            <div className="min-w-0 space-y-1.5">
              {side(
                match.matchedDescription,
                match.matchedDate,
                match.matchedAmount,
                tt[`banking.suggest.type.${match.matchedType}`]
              )}
              <div className="flex flex-wrap items-center gap-2">
                <StatusBadge tone={confidenceTone(match.confidence)}>
                  {formatMessage(tt["banking.suggest.confidence"], { value: match.confidence })}
                </StatusBadge>
                {reasons(match.matchReason) && (
                  <span className="text-caption text-muted-foreground">
                    {reasons(match.matchReason)}
                  </span>
                )}
              </div>
              {match.foreignDocument && (
                <p
                  className="text-caption text-muted-foreground"
                  data-testid={`foreign-hint-${match.bankTransactionId}`}
                >
                  {formatMessage(tt["banking.suggest.foreignHint"], {
                    currency: match.documentCurrency ?? "",
                    amount: new Intl.NumberFormat(locale, {
                      minimumFractionDigits: 2,
                      maximumFractionDigits: 2,
                    }).format(match.documentOpenAmount ?? 0),
                  })}
                </p>
              )}
            </div>
            <div className="flex items-center gap-2 md:justify-end">
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setSkipped((prev) => new Set(prev).add(match.bankTransactionId))}
              >
                {tt["banking.suggest.skip"]}
              </Button>
              {canMatchWithRate(match) && (
                <MatchWithRateButton
                  testId={`button-match-rate-${match.bankTransactionId}`}
                  disabled={!can("ledger.post")}
                  onClick={() => setRateMatch(match)}
                />
              )}
              <Button
                size="sm"
                variant="outline"
                disabled={apply.isPending || !!match.foreignDocument}
                {...gate("ledger.post")}
                onClick={() => submitApply([match])}
                data-testid={`button-accept-${match.bankTransactionId}`}
              >
                {tt["banking.suggest.accept"]}
              </Button>
            </div>
          </li>
        ))}
      </ul>
      {rateMatch && companyId && (
        <ForeignSuggestionMatchDialog
          open
          onOpenChange={(o) => {
            if (!o) setRateMatch(null);
          }}
          companyId={companyId}
          transactionId={rateMatch.bankTransactionId}
          lineAmount={rateMatch.bankAmount ?? 0}
          lineCurrency={baseCurrency.toUpperCase()}
          suggestion={rateMatch}
          canSubmit={() =>
            can("ledger.post") && !hasBankRowWriteInFlight(companyId, rateMatch.bankTransactionId)
          }
          onDone={() => scan.mutate()}
        />
      )}
    </Card>
  );
}
