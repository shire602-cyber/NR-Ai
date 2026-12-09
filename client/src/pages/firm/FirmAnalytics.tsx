import { useQuery } from "@tanstack/react-query";
import { PracticeNav } from "@/components/firm/PracticeNav";
import { PageHeader } from "@/components/ui/page-header";
import { SectionCard } from "@/components/ui/section-card";
import { StatCard, type StatDelta } from "@/components/ui/stat-card";
import { LoadErrorState } from "@/components/ui/load-error-state";
import { Money } from "@/components/ui/money";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { RankedBars, type RankedBarItem } from "@/components/ui/ranked-bars";
import { formatMessage, useTranslation } from "@/lib/i18n";
import { apiRequest } from "@/lib/queryClient";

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

  const comparison = comparisonQuery.data;
  const periodContext = t["firmOps.analyticsPeriodContext"];
  const noPriorHint = t["firmOps.analyticsPeriodNoPrior"];
  const currentRevenue =
    comparison && comparison.current.revenue !== null && Number.isFinite(comparison.current.revenue)
      ? comparison.current.revenue
      : null;
  const previousRevenue =
    comparison &&
    comparison.previous.revenue !== null &&
    Number.isFinite(comparison.previous.revenue)
      ? comparison.previous.revenue
      : null;
  const revenueDelta = comparison
    ? buildPeriodDelta(
        comparison.deltas.revenuePct,
        currentRevenue !== null && previousRevenue !== null && previousRevenue !== 0,
        periodContext
      )
    : undefined;
  const currentReceipts =
    comparison && Number.isFinite(comparison.current.receipts) ? comparison.current.receipts : null;
  const previousReceipts =
    comparison && Number.isFinite(comparison.previous.receipts)
      ? comparison.previous.receipts
      : null;
  const receiptsDelta = comparison
    ? buildPeriodDelta(
        comparison.deltas.receiptsPct,
        currentReceipts !== null && previousReceipts !== null && previousReceipts > 0,
        periodContext
      )
    : undefined;
  const currentInvoices =
    comparison && Number.isFinite(comparison.current.invoices) ? comparison.current.invoices : null;
  const previousInvoices =
    comparison && Number.isFinite(comparison.previous.invoices)
      ? comparison.previous.invoices
      : null;
  const invoicesDelta = comparison
    ? buildPeriodDelta(
        comparison.deltas.invoicesPct,
        currentInvoices !== null && previousInvoices !== null && previousInvoices > 0,
        periodContext
      )
    : undefined;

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

      {comparisonQuery.isPending ? (
        <div className="grid gap-4 sm:grid-cols-3">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-28" />
          ))}
        </div>
      ) : comparisonQuery.isError ? (
        <LoadErrorState
          compact
          error={comparisonQuery.error}
          onRetry={() => void comparisonQuery.refetch()}
          testId="analytics-comparison-error"
        />
      ) : comparison ? (
        <div className="grid gap-4 sm:grid-cols-3">
          <StatCard
            label={t["firmOps.analyticsPeriodRevenue"]}
            value={<Money amount={currentRevenue} currency="AED" />}
            delta={revenueDelta}
            hint={revenueDelta ? undefined : noPriorHint}
            testId="analytics-period-revenue"
          />
          <StatCard
            label={t["firmOps.analyticsPeriodReceipts"]}
            value={currentReceipts !== null ? currentReceipts : "—"}
            delta={receiptsDelta}
            hint={receiptsDelta ? undefined : noPriorHint}
            testId="analytics-period-receipts"
          />
          <StatCard
            label={t["firmOps.analyticsPeriodInvoices"]}
            value={currentInvoices !== null ? currentInvoices : "—"}
            delta={invoicesDelta}
            hint={invoicesDelta ? undefined : noPriorHint}
            testId="analytics-period-invoices"
          />
        </div>
      ) : null}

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
