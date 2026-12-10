import { useQuery } from "@tanstack/react-query";
import { PracticeNav } from "@/components/firm/PracticeNav";
import { PageHeader } from "@/components/ui/page-header";
import { SectionCard } from "@/components/ui/section-card";
import { StatCard, type StatCardProps, type StatDelta } from "@/components/ui/stat-card";
import { LoadErrorState } from "@/components/ui/load-error-state";
import { StaleDataNotice } from "@/components/ui/stale-data-notice";
import { Money } from "@/components/ui/money";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { RankedBars, type RankedBarItem } from "@/components/ui/ranked-bars";
import { formatMessage, useTranslation } from "@/lib/i18n";
import { apiRequest } from "@/lib/queryClient";
import { hasReadData, queryReadState } from "@/lib/queryReadState";

// ─── Types ────────────────────────────────────────────────────────────────────

interface RevenueData {
  totalMRR: number;
  revenueByClient: { companyId: string; companyName: string; totalRevenue: number }[];
  revenueGrowthPercent: number;
  avgRevenuePerClient: number;
}

interface UtilizationData {
  staffCount: number;
  clientsPerStaff: number;
  avgClientsPerAdmin: number;
  totalClients: number;
}

interface HealthSummaryData {
  healthDistribution: { healthy: number; attention: number; critical: number };
  topIssues: { type: string; count: number; affectedClients: number }[];
}

interface ComparisonSide {
  start: string;
  end: string;
  revenue: number | null;
  revenueUnknownCount: number;
  receipts: number;
  invoices: number;
}

interface ComparisonResponse {
  granularity: "month" | "quarter";
  current: ComparisonSide;
  previous: ComparisonSide;
  deltas: { revenuePct: number | null; receiptsPct: number; invoicesPct: number };
}

type PeriodCardKey = "revenue" | "receipts" | "invoices";

function toFiniteNumber(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) ? value : null;
}

function buildPeriodDelta(
  pct: number | null | undefined,
  allowed: boolean,
  context: string
): StatDelta | undefined {
  if (!allowed || pct === null || pct === undefined || !Number.isFinite(pct)) {
    return undefined;
  }
  const value = Object.is(pct, -0) ? 0 : pct;
  const direction: StatDelta["direction"] = value > 0 ? "up" : value < 0 ? "down" : "flat";
  const tone: StatDelta["tone"] = value > 0 ? "positive" : value < 0 ? "negative" : "neutral";
  const label = `${value > 0 ? "+" : ""}${value}%`;
  return { label, direction, tone, context };
}

function buildPeriodCard(
  key: PeriodCardKey,
  currentRaw: number | null | undefined,
  previousRaw: number | null | undefined,
  pct: number | null | undefined,
  periodContext: string,
  noPriorHint: string
): Pick<StatCardProps, "value" | "delta" | "hint" | "testId"> {
  const current = toFiniteNumber(currentRaw);
  const previous = toFiniteNumber(previousRaw);
  const allowDelta =
    current !== null && previous !== null && (key === "revenue" ? previous !== 0 : previous > 0);
  const delta = buildPeriodDelta(pct, allowDelta, periodContext);
  const hint = current !== null && previous === 0 ? noPriorHint : undefined;
  const value =
    key === "revenue" ? (
      <Money amount={current} currency="AED" />
    ) : current !== null ? (
      current
    ) : (
      "—"
    );
  return {
    value,
    delta,
    hint,
    testId: `analytics-period-${key}`,
  };
}

const ISSUE_LABEL: Record<string, string> = {
  overdue_invoices: "firmOps.issueOverdueInvoices",
  overdue_vat: "firmOps.issueOverdueVat",
};

const HEALTH_STATES = [
  { key: "healthy", variant: "success", labelKey: "pages.healthy" },
  { key: "attention", variant: "warning", labelKey: "pages.needsAttention" },
  { key: "critical", variant: "danger", labelKey: "pages.critical" },
] as const;

/** Firm analytics (NR-only, spec 3.17): revenue, utilisation and client health. */
export default function FirmAnalytics() {
  const { t } = useTranslation();

  const { data: revenue, isLoading: revLoading } = useQuery<RevenueData>({
    queryKey: ["/api/firm/analytics/revenue"],
  });
  const { data: utilization, isLoading: utilLoading } = useQuery<UtilizationData>({
    queryKey: ["/api/firm/analytics/utilization"],
  });
  const { data: health, isLoading: healthLoading } = useQuery<HealthSummaryData>({
    queryKey: ["/api/firm/analytics/client-health-summary"],
  });
  const comparisonQuery = useQuery<ComparisonResponse>({
    queryKey: ["/api/firm/command-center/metrics/comparison", "month"],
    queryFn: ({ signal }) =>
      apiRequest(
        "GET",
        "/api/firm/command-center/metrics/comparison?granularity=month",
        undefined,
        undefined,
        { signal }
      ),
  });

  const header = (
    <>
      <PageHeader
        eyebrow="Firm"
        title={t["firmOps.analyticsTitle"]}
        description={t["firmOps.analyticsDescription"]}
      />
      <PracticeNav />
    </>
  );

  if (revLoading || utilLoading || healthLoading) {
    return (
      <div className="space-y-6">
        {header}
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-28" />
          ))}
        </div>
        <Skeleton className="h-72" />
      </div>
    );
  }

  const growth = revenue?.revenueGrowthPercent ?? 0;
  const byClient = (revenue?.revenueByClient ?? []).slice(0, 10);
  const dist = health?.healthDistribution;
  const healthRows: RankedBarItem[] = dist
    ? HEALTH_STATES.map((s) => ({
        key: s.key,
        value: dist[s.key],
        label: (
          <Badge variant={s.variant} dot>
            {t[s.labelKey]}
          </Badge>
        ),
      }))
        .filter((r) => r.value > 0)
        .map((r) => ({ id: r.key, label: r.label, value: r.value, display: r.value }))
    : [];

  const comparisonState = queryReadState(comparisonQuery);
  const comparison = hasReadData(comparisonState) ? comparisonQuery.data : undefined;
  const periodContext = t["firmOps.analyticsPeriodContext"];
  const noPriorHint = t["firmOps.analyticsPeriodNoPrior"];
  const unknownRevenueCount = comparison
    ? Math.max(comparison.current.revenueUnknownCount, comparison.previous.revenueUnknownCount)
    : 0;

  return (
    <div className="space-y-6">
      {header}

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard
          label={t["firmOps.statMrr"]}
          value={<Money amount={revenue?.totalMRR ?? 0} currency="AED" />}
          delta={
            growth !== 0
              ? {
                  label: `${Math.abs(growth)}%`,
                  direction: growth > 0 ? "up" : "down",
                  tone: growth > 0 ? "positive" : "negative",
                  context: t["firmOps.vsLast30Days"],
                }
              : undefined
          }
        />
        <StatCard
          label={t["firmOps.statAvgPerClient"]}
          value={<Money amount={revenue?.avgRevenuePerClient ?? 0} currency="AED" />}
        />
        <StatCard
          label={t["firmOps.statClients"]}
          value={utilization?.totalClients ?? 0}
          hint={formatMessage(t["firmOps.staffCount"], { count: utilization?.staffCount ?? 0 })}
        />
        <StatCard
          label={t["firmOps.statClientsPerStaff"]}
          value={utilization?.clientsPerStaff ?? 0}
        />
      </div>

      <section className="space-y-3" aria-labelledby="analytics-period-heading">
        <h2 id="analytics-period-heading" className="text-h3 font-semibold text-foreground">
          {t["firmOps.analyticsPeriodHeading"]}
        </h2>
        {comparisonState === "pending" ? (
          <div className="grid gap-4 sm:grid-cols-3">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-28" />
            ))}
          </div>
        ) : comparisonState === "error" ? (
          <LoadErrorState
            compact
            error={comparisonQuery.error}
            onRetry={() => void comparisonQuery.refetch()}
            testId="analytics-comparison-error"
          />
        ) : comparison ? (
          <>
            {comparisonState === "stale" && (
              <StaleDataNotice
                onRetry={() => void comparisonQuery.refetch()}
                testId="analytics-comparison-stale"
              />
            )}
            <div className="grid gap-4 sm:grid-cols-3">
              <StatCard
                label={t["firmCommandCenter.revenueExVat"]}
                {...buildPeriodCard(
                  "revenue",
                  comparison.current.revenue,
                  comparison.previous.revenue,
                  comparison.deltas.revenuePct,
                  periodContext,
                  noPriorHint
                )}
              />
              <StatCard
                label={t["firmOps.analyticsPeriodReceipts"]}
                {...buildPeriodCard(
                  "receipts",
                  comparison.current.receipts,
                  comparison.previous.receipts,
                  comparison.deltas.receiptsPct,
                  periodContext,
                  noPriorHint
                )}
              />
              <StatCard
                label={t["firmOps.analyticsPeriodInvoices"]}
                {...buildPeriodCard(
                  "invoices",
                  comparison.current.invoices,
                  comparison.previous.invoices,
                  comparison.deltas.invoicesPct,
                  periodContext,
                  noPriorHint
                )}
              />
            </div>
            <p className="text-caption text-muted-foreground" data-testid="revenue-basis">
              {t["firmCommandCenter.revenueBasis"]}
              {unknownRevenueCount > 0
                ? ` ${formatMessage(t["firmAr.partialNote"], { count: unknownRevenueCount })}`
                : null}
            </p>
          </>
        ) : null}
      </section>

      <div className="grid items-start gap-6 xl:grid-cols-3">
        <SectionCard className="xl:col-span-2" title={t["firmOps.revenueByClient"]}>
          {byClient.length === 0 ? (
            <p className="text-small text-muted-foreground">{t["firmOps.revenueByClientEmpty"]}</p>
          ) : (
            <RankedBars
              testId="firm-revenue-by-client"
              aria-label={t["firmOps.revenueByClient"]}
              currency="AED"
              limit={10}
              items={byClient.map((r) => ({
                id: r.companyId,
                label: r.companyName,
                value: r.totalRevenue,
              }))}
            />
          )}
        </SectionCard>

        <SectionCard title={t["firmOps.clientHealth"]}>
          {healthRows.length === 0 ? (
            <p className="text-small text-muted-foreground">{t["firmOps.clientHealthEmpty"]}</p>
          ) : (
            <RankedBars
              items={healthRows}
              testId="firm-client-health"
              aria-label={t["firmOps.clientHealth"]}
            />
          )}
          {(health?.topIssues?.length ?? 0) > 0 && (
            <div className="mt-5 space-y-2 border-t border-border pt-4">
              <p className="text-caption font-medium text-muted-foreground">
                {t["firmOps.topIssues"]}
              </p>
              <ul className="space-y-1.5">
                {health!.topIssues.map((issue) => (
                  <li key={issue.type} className="text-small text-foreground">
                    {ISSUE_LABEL[issue.type] ? t[ISSUE_LABEL[issue.type]] : t["firmOps.issueOther"]}
                    <span className="text-muted-foreground">
                      {" · "}
                      {formatMessage(t["firmOps.issueCounts"], {
                        count: issue.count,
                        clients: issue.affectedClients,
                      })}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </SectionCard>
      </div>
    </div>
  );
}
