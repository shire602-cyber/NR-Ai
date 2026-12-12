import { useRef, useState } from "react";
import { uaeToday } from "@shared/uae-date";
import { useDisabledFeatures } from "@/hooks/useDisabledFeatures";
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { canPerform, companyAccessQueryKey, type CompanyAccess } from "@/lib/auth";
import { useEdgeFade } from "@/components/ui/use-scroll-fade";
import { Link } from "wouter";
import { ArrowRight, CheckCircle2 } from "lucide-react";
import { EInvoiceAttentionChip } from "@/components/einvoice/EInvoiceAttentionChip";
import { useEInvoiceAttention } from "@/components/einvoice/einvoice-attention";
import { Skeleton } from "@/components/ui/skeleton";
import { LoadErrorState } from "@/components/ui/load-error-state";
import { classifyLoadError } from "@/lib/loadError";
import { apiRequest } from "@/lib/queryClient";
import { cn } from "@/lib/utils";
import { useTranslation } from "@/lib/i18n";
import {
  buildNeedsYouChips,
  type BankReportLike,
  type NeedsYouChip,
  type PayrollRunLike,
  type VatStatusLike,
} from "./needsYou";

type LoadState = Pick<
  UseQueryResult,
  "isError" | "isFetching" | "isLoading" | "error" | "errorUpdatedAt" | "dataUpdatedAt" | "refetch"
>;

const TONE_DOT: Record<NeedsYouChip["tone"], string> = {
  danger: "bg-destructive",
  warning: "bg-warning",
  info: "bg-info",
};

/** Last non-null error a query reported (state, adjusted during render; no ref reads). */
function useRetainedError(error: unknown): unknown {
  const [last, setLast] = useState<unknown>(error ?? null);
  if (error && error !== last) setLast(error);
  return error ?? last;
}

/**
 * Linked action chips under the period tabs (replaces the one-line insight sentence).
 * Reads data the dashboard already caches (invoice summary, compliance overview) plus the bank lines
 * and payroll runs lists; a list the user cannot read simply contributes no chip.
 */
export function NeedsYouStrip({
  companyId,
  overdueInvoices,
  compliance,
  complianceQuery,
  hideEinvoiceChip = false,
}: {
  companyId: string | null | undefined;
  /** Sent / part-paid invoices due before today (server count); undefined while loading or failed. */
  overdueInvoices: number | undefined;
  compliance: { vatStatus?: VatStatusLike | null } | null | undefined;
  /** State of the compliance (VAT) query; a failure there must not read as "nothing needs you". */
  complianceQuery?: LoadState;
  /** Hide the e-invoicing readiness chip while Getting started is showing the same step. */
  hideEinvoiceChip?: boolean;
}) {
  const stripRef = useRef<HTMLElement>(null);
  const fade = useEdgeFade(stripRef);
  const { t } = useTranslation();
  const tt = t as Record<string, string>;
  // T-732: the unreconciled count is the SQL aggregate of /report, not a count over every line.
  const bank = useQuery<BankReportLike>({
    queryKey: ["/api/companies", companyId, "bank-statements", "report"],
    enabled: !!companyId,
    retry: false,
    staleTime: 60_000,
  });
  // The payroll list answers 403 to roles without payroll access (companyRolePolicy
  // PAYROLL_READ): ask only once the role is known to hold one of those permissions.
  const access = useQuery<CompanyAccess>({
    queryKey: companyAccessQueryKey(companyId),
    enabled: !!companyId,
    staleTime: 60_000,
  });
  const known = !!access.data && Array.isArray(access.data.permissions);
  const payrollDisabled = useDisabledFeatures().includes("payroll");
  const canReadPayroll =
    known &&
    !payrollDisabled &&
    (canPerform(access.data, "payroll.manage") || canPerform(access.data, "payroll.approve"));
  const payroll = useQuery<PayrollRunLike[]>({
    queryKey: ["/api/companies", companyId, "payroll-runs"],
    queryFn: () => apiRequest("GET", `/api/companies/${companyId}/payroll-runs`),
    enabled: !!companyId && canReadPayroll,
    retry: false,
    staleTime: 60_000,
  });
  const readiness = useEInvoiceAttention(companyId);
  // A refetch of a query that has no data clears `error`; remember the last settled error so a
  // 403 stays "forbidden" and a 500 keeps its copy while the retry runs.
  const retained = {
    bank: useRetainedError(bank.error),
    access: useRetainedError(access.error),
    payroll: useRetainedError(payroll.error),
    compliance: useRetainedError(complianceQuery?.error),
  };
  const attentionShown = readiness.attention !== null && !readiness.failed && !hideEinvoiceChip;
  const attentionHidden = readiness.attention !== null && !readiness.failed && hideEinvoiceChip;
  if (!companyId) return null;
  if (overdueInvoices === undefined) {
    if (!attentionShown && !readiness.failed) return null;
    return (
      <nav
        ref={stripRef}
        style={fade}
        aria-label={tt["dashboard.needsYouLabel"]}
        className="-mx-gutter flex snap-x items-center gap-3 overflow-x-auto px-gutter pb-1 [scrollbar-width:none] sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0 sm:pb-0 [&>*]:snap-start"
        data-testid="dashboard-needs-you"
      >
        <EInvoiceAttentionChip companyId={companyId} className="shrink-0" />
      </nav>
    );
  }
  // A list the role cannot read (403) contributes no chip; any other failure (including the
  // access lookup and the compliance overview, whose failure skips payroll / the VAT chip) means
  // the strip cannot say "nothing needs you", so it must not show the all-clear. A query that
  // is refetching after an error counts as still failed, so a retry does not flash the all-clear.
  const reads: Array<[keyof typeof retained, LoadState]> = [
    ["bank", bank],
    ["access", access],
    ["payroll", payroll],
    ...(complianceQuery
      ? ([["compliance", complianceQuery]] as Array<[keyof typeof retained, LoadState]>)
      : []),
  ];
  // Failed = the last settled result is an error: either it is in error now, or it is refetching
  // and the last settle was an error (errorUpdatedAt newer than dataUpdatedAt). A recovered query
  // has newer data, so later refetches never count as failed.
  const failed = reads.filter(
    ([key, q]) =>
      (q.isError || (q.isFetching && (q.errorUpdatedAt ?? 0) > (q.dataUpdatedAt ?? 0))) &&
      classifyLoadError(q.error ?? retained[key]) !== "forbidden"
  );
  const failedRead = failed[0]
    ? { key: failed[0][0], error: failed[0][1].error ?? retained[failed[0][0]] }
    : undefined;
  const retryFailed = () => {
    for (const [, q] of reads) if (q.isError) void q.refetch();
    if (readiness.failed) readiness.retry();
  };
  // First load: a contributing query that is fetching with no result yet. Until every one has
  // settled the strip cannot know there is nothing to do, so it shows a neutral loading state.
  // A refetch after an error also reports isLoading (the error clears); it has settled before.
  const loading =
    reads.some(([, q]) => q.isLoading === true && (q.errorUpdatedAt ?? 0) === 0) ||
    readiness.loading;
  const chips = buildNeedsYouChips(
    {
      overdueInvoices,
      bankReport: bank.data,
      payrollRuns: payroll.data,
      vatStatus: compliance?.vatStatus ?? null,
      todayIso: uaeToday(),
    },
    tt
  );
  const total = chips.length + (attentionShown ? 1 : 0);
  if (total === 0 && !failedRead && !loading && attentionHidden) return null;

  return (
    // Phones: one scrolling row with a fade on the clipped edge (spec 3.6 / G4).
    <nav
      ref={stripRef}
      style={fade}
      aria-label={tt["dashboard.needsYouLabel"]}
      className="-mx-gutter flex snap-x items-center gap-3 overflow-x-auto px-gutter pb-1 [scrollbar-width:none] sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0 sm:pb-0 [&>*]:snap-start"
      data-testid="dashboard-needs-you"
    >
      {total === 0 && failedRead ? (
        <LoadErrorState
          compact
          error={failedRead.error}
          onRetry={retryFailed}
          retrying={reads.some(([, q]) => q.isFetching)}
          title={tt["dashboard.needsLoadFailedTitle"]}
          description={tt["dashboard.needsLoadFailedBody"]}
          forbiddenDescription={tt["dashboard.loadForbiddenBody"]}
          testId="needs-you-load-error"
        />
      ) : total === 0 && loading ? (
        <span
          role="status"
          aria-busy="true"
          aria-label={tt["dashboard.needsLoading"]}
          className="inline-flex h-10 items-center"
          data-testid="needs-you-loading"
        >
          <Skeleton className="h-10 w-56 rounded-full" />
        </span>
      ) : total === 0 && !readiness.failed ? (
        <span
          className="inline-flex h-10 items-center gap-2 rounded-full border border-border bg-card px-4 text-small text-muted-foreground shadow-card-soft"
          data-testid="needs-you-clear"
        >
          <CheckCircle2 className="h-4 w-4 text-success" aria-hidden />
          {tt["dashboard.needsNothing"]}
        </span>
      ) : (
        chips.map((chip) => {
          const Icon = chip.icon;
          return (
            <Link
              key={chip.id}
              href={chip.href}
              className="card-interactive group inline-flex h-10 shrink-0 items-center gap-2.5 rounded-full border border-border bg-card ps-3.5 pe-4 text-small font-medium text-foreground shadow-card-soft transition-[border-color,box-shadow,transform] duration-base ease-out hover:border-border-strong hover:shadow-card-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid={`needs-you-${chip.id}`}
            >
              <span aria-hidden className={cn("h-2 w-2 rounded-full", TONE_DOT[chip.tone])} />
              <Icon className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
              <span className="whitespace-nowrap">{chip.label}</span>
              <ArrowRight
                className="nudge-on-hover h-3.5 w-3.5 text-muted-foreground opacity-60 group-hover:opacity-100 rtl:[scale:-1_1]"
                aria-hidden
              />
            </Link>
          );
        })
      )}
      {(attentionShown || readiness.failed) && (
        <EInvoiceAttentionChip companyId={companyId} className="shrink-0" />
      )}
      {total > 0 && failedRead && (
        <button
          type="button"
          onClick={retryFailed}
          className="inline-flex h-10 shrink-0 items-center gap-2 whitespace-nowrap rounded-full border border-warning/30 bg-warning-subtle px-4 text-small text-warning-subtle-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="needs-you-partial"
        >
          {tt["dashboard.needsPartial"]}
          <span className="font-medium">{tt["components.errorRetry"]}</span>
        </button>
      )}
    </nav>
  );
}
