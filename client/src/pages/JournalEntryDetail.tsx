import { localizeJournalLine, localizeJournalMemo } from "@/lib/journal-memo";
import { DatePicker } from "@/components/ui/date-picker";
import { T } from "@/components/layout/T";
import { useState } from "react";
import { useParams, Link } from "wouter";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { useToast } from "@/hooks/use-toast";
import { isJournalApproverRole } from "@shared/permissions";
import { useCompanyPermission } from "@/hooks/useCompanyPermission";
import { formatMessage, useTranslation } from "@/lib/i18n";
import { formatDate } from "@/lib/format";
import { PageHeader } from "@/components/ui/page-header";
import { LoadErrorState } from "@/components/ui/load-error-state";
import { classifyLoadError } from "@/lib/loadError";
import { SectionCard } from "@/components/ui/section-card";
import { Alert } from "@/components/ui/alert";
import { Money, MoneyCell } from "@/components/ui/money";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { evidenceSourceHref } from "@/lib/evidenceLinks";
import { ArrowLeft, CheckCircle2, XCircle, Clock, FileText, RotateCcw, Ban } from "lucide-react";
import { accountDisplayName } from "@/lib/account-name";

interface JournalLine {
  id: string;
  entryId: string;
  accountId: string;
  debit: string | number;
  credit: string | number;
  description?: string | null;
  /** Stored key + params of a system line description (migration 0132). */
  lineKey?: string | null;
  lineParams?: Record<string, string> | null;
  account?: {
    id: string;
    code: string;
    nameEn: string;
    nameAr: string | null;
    type: string;
  };
}

interface JournalEntry {
  id: string;
  companyId: string;
  entryNumber: string;
  date: string;
  memo: string | null;
  // Ledger-effect status. A reversed/voided original stays "posted".
  status: "draft" | "posted" | "void";
  // Derived by the API from reversedByEntryId + reversalKind.
  lifecycleStatus: "draft" | "posted" | "reversed" | "voided" | "void";
  source: string | null;
  sourceId: string | null;
  entryKind: string;
  approvalStatus: string | null;
  createdBy?: string | null;
  reversedByEntryId: string | null;
  reversalOf: string | null;
  reversedByEntry: { id: string; entryNumber: string; date: string } | null;
  reversalOfEntry: { id: string; entryNumber: string; date: string } | null;
  createdAt: string;
  lines: JournalLine[];
}

/** Integer fils from an API amount (number or decimal string). */
function fils(v: string | number | null | undefined): number {
  return Math.round(Number(v || 0) * 100);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default function JournalEntryDetail() {
  const { id } = useParams<{ id: string }>();
  return <JournalEntryDetailInner key={id ?? ""} id={id} />;
}

function JournalEntryDetailInner({ id }: { id: string | undefined }) {
  const { t, locale } = useTranslation();
  const { gate, gateApproval, role, known } = useCompanyPermission();
  // The server's approve route also needs an approver role (APPROVER_ROLE_REQUIRED), which is
  // narrower than ledger.post (a bookkeeper has it but cannot approve).
  const approveGate = (makerId: string | null | undefined) => {
    const base = gateApproval("ledger.post", makerId);
    if ("disabled" in base) return base;
    if (known && role && !isJournalApproverRole(role)) {
      return {
        disabled: true,
        title: t["journal.approverRoleRequired"],
        "data-permission-denied": "true",
      };
    }
    return base;
  };
  const { toast } = useToast();
  const [reverseDate, setReverseDate] = useState("");
  const [reason, setReason] = useState("");

  const {
    data: entry,
    isLoading,
    error,
    refetch,
  } = useQuery<JournalEntry>({
    queryKey: [`/api/journal/${id}`],
    enabled: !!id,
  });

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: [`/api/journal/${id}`] });
    queryClient.invalidateQueries({ queryKey: ["/api/companies"] });
  };
  const onError = (error: { message?: string }) =>
    toast({
      variant: "destructive",
      title: t["journal.actionFailed"],
      description: error?.message,
    });

  const reverseMutation = useMutation({
    mutationFn: () =>
      apiRequest("POST", `/api/journal/${id}/reverse`, {
        reason: reason || null,
        date: reverseDate || null,
      }),
    onSuccess: (data: { reversalNumber?: string }) => {
      invalidate();
      toast({
        title: t["journal.reversedToast"],
        description: formatMessage(t["journal.reversedToastBody"], {
          number: data?.reversalNumber ?? "",
        }),
      });
    },
    onError,
  });
  const voidMutation = useMutation({
    mutationFn: () => apiRequest("POST", `/api/journal/${id}/void`, { reason: reason || null }),
    onSuccess: () => {
      invalidate();
      toast({ title: t["journal.voidedToast"] });
    },
    onError,
  });
  const approveMutation = useMutation({
    mutationFn: () => apiRequest("POST", `/api/journal/${id}/approve`, {}),
    onSuccess: () => {
      invalidate();
      toast({ title: t["journal.approvedToast"] });
    },
    onError,
  });

  const accountTypeLabel = (type?: string | null) =>
    type
      ? ((
          {
            asset: t["screens.typeAsset"],
            liability: t["screens.typeLiability"],
            equity: t["screens.typeEquity"],
            income: t["screens.typeIncome"],
            expense: t["screens.typeExpense"],
          } as Record<string, string>
        )[type] ?? type)
      : "—";

  const getStatusBadge = (entry: JournalEntry) => {
    switch (entry.lifecycleStatus ?? entry.status) {
      case "posted":
        return (
          <Badge variant="success">
            <CheckCircle2 className="w-3 h-3 me-1" />
            {t["journal.statusPosted"]}
          </Badge>
        );
      case "draft":
        return (
          <Badge variant="neutral">
            <Clock className="w-3 h-3 me-1" />
            {entry.approvalStatus === "pending"
              ? t["journal.statusPendingApproval"]
              : t["journal.statusDraft"]}
          </Badge>
        );
      case "reversed":
        return (
          <Badge variant="danger">
            <RotateCcw className="w-3 h-3 me-1" />
            {t["journal.statusReversed"]}
          </Badge>
        );
      case "voided":
        return (
          <Badge variant="danger">
            <Ban className="w-3 h-3 me-1" />
            {t["journal.statusVoided"]}
          </Badge>
        );
      case "void":
        return <Badge variant="outline">{t["journal.statusVoid"]}</Badge>;
      default:
        return <Badge variant="outline">{entry.status}</Badge>;
    }
  };

  const getSourceBadge = (source: string | null) => {
    if (!source) return null;
    const sourceLabels: Record<string, string> = {
      invoice: t["journal.sourceInvoice"],
      receipt: t["journal.sourceReceipt"],
      manual: t["journal.sourceManual"],
      payment: t["journal.sourcePayment"],
      reversal: t["journal.sourceReversal"],
      journal_template: t["journal.sourceTemplate"],
      payroll: t["journal.sourcePayroll"],
      bill: t["journal.sourceBill"],
      bill_payment: t["journal.sourceBillPayment"],
      credit_note: t["journal.sourceCreditNote"],
      depreciation: t["journal.sourceDepreciation"],
      fx_revaluation: t["journal.sourceFxRevaluation"],
      inventory: t["journal.sourceInventory"],
      opening_balance: t["journal.sourceOpeningBalance"],
    };

    // G8: never the raw source code; unknown codes read as "System entry".
    return (
      <Badge variant="outline">
        <FileText className="w-3 h-3 me-1" />
        {sourceLabels[source] || t["journal.sourceSystem"]}
      </Badge>
    );
  };

  if (isLoading) {
    return (
      <div className="space-y-6">
        <div className="flex items-center gap-4">
          <Skeleton className="h-10 w-10" />
          <Skeleton className="h-8 w-64" />
        </div>
        <Card>
          <CardHeader>
            <Skeleton className="h-6 w-48" />
            <Skeleton className="h-4 w-32" />
          </CardHeader>
          <CardContent>
            <div className="space-y-4">
              <Skeleton className="h-40 w-full" />
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  // A failed load (server error, offline) must not read as "not found": it can be retried.
  if (error && classifyLoadError(error) !== "notFound") {
    return (
      <div className="space-y-6">
        <PageHeader
          backHref="/journal"
          backLabel={t["pageLabels.viewAllEntries"]}
          title={t["firm.loadFailedTitle"]}
        />
        <LoadErrorState
          error={error}
          onRetry={() => void refetch()}
          testId="journal-entry-load-error"
        />
      </div>
    );
  }

  if (error || !entry) {
    return (
      <div className="space-y-6">
        <div className="flex items-center gap-4">
          <Button
            asChild
            variant="ghost"
            size="icon"
            aria-label={t["pageLabels.returnToJournal"]}
            data-testid="button-back-to-journal"
          >
            <Link href="/journal">
              <ArrowLeft className="w-5 h-5 rtl:-scale-x-100" />
            </Link>
          </Button>
          <h1 className="text-2xl font-bold">
            <T k="pageLabels.journalEntryNotFound" />
          </h1>
        </div>
        <Card>
          <CardContent className="py-12 text-center">
            <XCircle className="w-12 h-12 mx-auto mb-4 text-muted-foreground" />
            <p className="text-muted-foreground">
              <T k="pageLabels.theRequestedJournalEntryCouldNotBeFound" />
            </p>
            <Button asChild className="mt-4" data-testid="button-return-to-journal">
              <Link href="/journal">
                <T k="pageLabels.returnToJournal" />
              </Link>
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  // Exact comparison in integer fils (no 0.01 tolerance).
  const totalDebitFils = entry.lines.reduce((sum, line) => sum + fils(line.debit), 0);
  const totalCreditFils = entry.lines.reduce((sum, line) => sum + fils(line.credit), 0);
  const totalDebit = totalDebitFils / 100;
  const totalCredit = totalCreditFils / 100;
  const isBalanced = totalDebitFils === totalCreditFils;
  const canReverse = entry.lifecycleStatus === "posted" && entry.entryKind !== "reversal";
  const canApprove = entry.status === "draft" && entry.approvalStatus === "pending";
  const createdByDisplay =
    entry.createdBy && !UUID_RE.test(entry.createdBy) ? entry.createdBy : null;
  const hasSourceDocument = Boolean(entry.source && entry.source !== "manual" && entry.sourceId);
  const sourceProofHref =
    entry.source && entry.source !== "manual" && entry.sourceId
      ? evidenceSourceHref(entry.source, entry.sourceId)
      : evidenceSourceHref("journal_entry", entry.id, "evidence-audit-trail");

  return (
    <div className="space-y-6">
      <PageHeader
        backHref="/journal"
        backLabel={t["pageLabels.viewAllEntries"]}
        eyebrow={t["journal.pageEyebrow"]}
        title={
          <>
            {t["screens.journalEntry"]}{" "}
            <span dir="ltr" className="tabular-nums [unicode-bidi:isolate]">
              {entry.entryNumber}
            </span>
          </>
        }
        testId="text-journal-entry-number"
        description={
          <span className="flex flex-wrap items-center gap-2">
            <span>{formatDate(entry.date, locale)}</span>
            {getStatusBadge(entry)}
            {getSourceBadge(entry.source)}
          </span>
        }
        actions={
          <>
            {canReverse && (
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button variant="ghost" data-testid="button-void-entry" {...gate("ledger.post")}>
                    <Ban aria-hidden />
                    {t["journal.void"]}
                  </Button>
                </AlertDialogTrigger>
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
                      onClick={() => {
                        if (!id || (entry.id && entry.id !== id)) return;
                        voidMutation.mutate();
                      }}
                      className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                    >
                      {t["journal.confirmVoid"]}
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            )}
            {canReverse && (
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button
                    variant="outline"
                    data-testid="button-reverse-entry"
                    {...gate("ledger.post")}
                  >
                    <RotateCcw aria-hidden />
                    {t["journal.reverse"]}
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>{t["journal.reverseTitle"]}</AlertDialogTitle>
                    <AlertDialogDescription>
                      {t["journal.reverseDescription"]}
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <div className="space-y-3">
                    <div className="space-y-1">
                      <Label htmlFor="reversal-date">{t["journal.reversalDate"]}</Label>
                      <DatePicker
                        id="reversal-date"
                        value={reverseDate}
                        onChange={(value) => setReverseDate(value)}
                        data-testid="input-reversal-date"
                      />
                      <p className="text-xs text-muted-foreground">
                        {t["journal.reversalDateHint"]}
                      </p>
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="reversal-reason">{t["journal.reason"]}</Label>
                      <Input
                        id="reversal-reason"
                        value={reason}
                        onChange={(e) => setReason(e.target.value)}
                        data-testid="input-reversal-reason"
                      />
                    </div>
                  </div>
                  <AlertDialogFooter>
                    <AlertDialogCancel>
                      <T k="pages.cancel" />
                    </AlertDialogCancel>
                    <AlertDialogAction
                      onClick={() => {
                        if (!id || (entry.id && entry.id !== id)) return;
                        reverseMutation.mutate();
                      }}
                    >
                      {t["journal.confirmReverse"]}
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            )}
            {canApprove && (
              <Button
                onClick={() => {
                  if (!id || (entry.id && entry.id !== id)) return;
                  approveMutation.mutate();
                }}
                data-testid="button-approve-entry"
                {...approveGate(entry.createdBy)}
                disabled={approveMutation.isPending || "disabled" in approveGate(entry.createdBy)}
              >
                <CheckCircle2 aria-hidden />
                {t["journal.approve"]}
              </Button>
            )}
          </>
        }
      />

      {!isBalanced && (
        <Alert tone="danger" title={t["screens.notBalanced"]} data-testid="alert-unbalanced-entry">
          <span className="inline-flex flex-wrap items-center gap-1.5">
            <span>{t["journal.imbalanceDifference"]}</span>
            <Money
              amount={Math.abs(totalDebitFils - totalCreditFils) / 100}
              className="font-semibold"
            />
          </span>
        </Alert>
      )}

      <SectionCard
        title={t["screens.entryLines"]}
        description={t["pageLabels.doubleEntryTransactionDetails"]}
        flush
      >
        {entry.memo && (
          <div className="border-b border-border px-card pb-4 text-sm">
            <span className="me-1.5 font-medium text-foreground">{t["screens.memo"]}:</span>
            <span
              dir="auto"
              className="text-muted-foreground [unicode-bidi:isolate]"
              data-testid="text-memo"
            >
              {localizeJournalMemo(t, entry.memo, locale, entry)}
            </span>
          </div>
        )}
        <Table className="mobile-fit">
          <TableHeader>
            <TableRow>
              <TableHead>{t["screens.code"]}</TableHead>
              <TableHead className="w-full">
                <T k="pageLabels.accountName" />
              </TableHead>
              <TableHead className="hidden sm:table-cell">{t["screens.type"]}</TableHead>
              <TableHead data-numeric="">{t["screens.debit"]}</TableHead>
              <TableHead data-numeric="">{t["screens.credit"]}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {entry.lines.map((line, index) => (
              <TableRow key={line.id} data-testid={`row-journal-line-${index}`}>
                <TableCell data-nowrap="" className="tabular-nums text-muted-foreground">
                  {line.account?.code || "—"}
                </TableCell>
                <TableCell data-truncate="" dir="auto">
                  {accountDisplayName(line.account, locale) || t["screens.unknownAccount"]}
                  {line.description ? (
                    <span
                      dir="auto"
                      className="block truncate text-caption text-muted-foreground"
                      data-testid={`text-line-description-${index}`}
                    >
                      {localizeJournalLine(t, locale, line, entry)}
                    </span>
                  ) : null}
                </TableCell>
                <TableCell data-nowrap="" className="hidden text-muted-foreground sm:table-cell">
                  {accountTypeLabel(line.account?.type)}
                </TableCell>
                <TableCell data-numeric="">
                  {fils(line.debit) > 0 ? (
                    <Money amount={fils(line.debit) / 100} showCurrency={false} />
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  )}
                </TableCell>
                <TableCell data-numeric="">
                  {fils(line.credit) > 0 ? (
                    <Money amount={fils(line.credit) / 100} showCurrency={false} />
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
          <TableFooter>
            <TableRow>
              <TableCell colSpan={2}>
                <T k="pages.totals" />
              </TableCell>
              <TableCell className="hidden sm:table-cell" />
              <MoneyCell amount={totalDebit} />
              <MoneyCell amount={totalCredit} />
            </TableRow>
          </TableFooter>
        </Table>
      </SectionCard>

      {(entry.reversedByEntryId || entry.reversalOf) && (
        <Card className="border-warning/30" data-testid="card-reversal-information">
          <CardHeader>
            <CardTitle className="text-lg text-warning">
              {t["journal.reversalInformation"]}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            {entry.reversedByEntryId && (
              <p className="text-muted-foreground" data-testid="text-reversed-by">
                {entry.lifecycleStatus === "voided"
                  ? t["journal.thisEntryVoided"]
                  : t["journal.thisEntryReversed"]}{" "}
                {formatMessage(
                  entry.lifecycleStatus === "voided"
                    ? t["journal.voidedBy"]
                    : t["journal.reversedBy"],
                  { number: entry.reversedByEntry?.entryNumber ?? "" }
                )}{" "}
                <Button
                  asChild
                  variant="ghost"
                  className="text-primary p-0 h-auto"
                  data-testid="link-reversal-entry"
                >
                  <Link href={`/journal/${entry.reversedByEntryId}`}>
                    {t["journal.viewReversalEntry"]}
                  </Link>
                </Button>
              </p>
            )}
            {entry.reversalOf && (
              <p className="text-muted-foreground" data-testid="text-reversal-of">
                {t["journal.thisEntryIsReversal"]}{" "}
                {formatMessage(t["journal.reversalOf"], {
                  number: entry.reversalOfEntry?.entryNumber ?? "",
                })}{" "}
                <Button
                  asChild
                  variant="ghost"
                  className="text-primary p-0 h-auto"
                  data-testid="link-original-entry"
                >
                  <Link href={`/journal/${entry.reversalOf}`}>
                    {t["journal.viewOriginalEntry"]}
                  </Link>
                </Button>
              </p>
            )}
          </CardContent>
        </Card>
      )}

      <div
        className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-muted-foreground"
        data-testid="journal-entry-metadata"
      >
        <span>
          {t["screens.created"]}:{" "}
          <span className="text-foreground" data-testid="text-created-at">
            {formatDate(entry.createdAt, locale)}
          </span>
        </span>
        {createdByDisplay && (
          <>
            <span aria-hidden>·</span>
            <span>
              {t["journal.createdBy"]}:{" "}
              <span
                dir="auto"
                className="text-foreground [unicode-bidi:isolate]"
                data-testid="text-created-by"
              >
                {createdByDisplay}
              </span>
            </span>
          </>
        )}
        {/* G8: internal ids are not shown; the proof link opens the source document. */}
        {entry.sourceId && !UUID_RE.test(entry.sourceId) && (
          <>
            <span aria-hidden>·</span>
            <span>
              {t["screens.sourceId"]}:{" "}
              <span dir="ltr" className="tabular-nums text-foreground [unicode-bidi:isolate]">
                {entry.sourceId}
              </span>
            </span>
          </>
        )}
        <span aria-hidden>·</span>
        <Link
          href={sourceProofHref}
          className="font-medium text-primary underline-offset-4 hover:underline max-md:inline-flex max-md:min-h-11 max-md:items-center"
          data-testid="link-source-document"
        >
          {hasSourceDocument ? t["journal.viewSourceDocument"] : t["journal.viewAuditTrail"]}
        </Link>
      </div>
    </div>
  );
}
