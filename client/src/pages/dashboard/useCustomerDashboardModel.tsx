import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "@/lib/i18n";
import { useDefaultCompany } from "@/hooks/useDefaultCompany";
import { apiRequest } from "@/lib/queryClient";
import { useDashboardPeriod } from "./period";
import type { DashboardInvoiceSummary, DashboardStats } from "./types";
import { trendNetProfit } from "./profitFigure";

export function useCustomerDashboardModel() {
  const { t, locale } = useTranslation();
  const { companyId: selectedCompanyId, company: selectedCompany } = useDefaultCompany();

  const {
    choice: periodChoice,
    setChoice: setPeriodChoice,
    query: periodQuery,
  } = useDashboardPeriod();

  const {
    data: stats,
    isLoading: statsLoading,
    error: statsError,
    refetch: refetchStats,
  } = useQuery<DashboardStats>({
    queryKey: ["/api/companies", selectedCompanyId, "dashboard/stats", periodQuery],
    queryFn: () =>
      apiRequest("GET", `/api/companies/${selectedCompanyId}/dashboard/stats${periodQuery}`),
    enabled: !!selectedCompanyId,
    retry: 1,
  });

  // T-1052: the server sends the 4 recent rows and the counts the dashboard shows, instead of
  // every invoice (?all=true) and every journal entry. The keys sit under the old
  // [.., "invoices"] / [.., "journal"] keys, so a save that invalidates those refreshes these.
  const { data: invoiceSummary, isLoading: invoicesLoading } = useQuery<DashboardInvoiceSummary>({
    queryKey: ["/api/companies", selectedCompanyId, "invoices", "dashboard-summary"],
    queryFn: () =>
      apiRequest("GET", `/api/companies/${selectedCompanyId}/invoices/dashboard-summary`),
    enabled: !!selectedCompanyId,
  });
  const recentInvoices = invoiceSummary?.recent;

  const { data: journalPresence } = useQuery<{ hasEntries: boolean }>({
    queryKey: ["/api/companies", selectedCompanyId, "journal", "has-entries"],
    queryFn: () => apiRequest("GET", `/api/companies/${selectedCompanyId}/journal/has-entries`),
    enabled: !!selectedCompanyId,
  });
  const hasJournalEntries = journalPresence?.hasEntries;

  const expenseData = stats?.topExpenseCategories;
  const expenseLoading = statsLoading;
  const monthlyTrends = stats?.monthlyTrends;
  const trendsLoading = statsLoading;

  const complianceQuery = useQuery<any>({
    queryKey: ["/api/companies", selectedCompanyId, "compliance/overview"],
    enabled: !!selectedCompanyId,
    retry: 1,
  });
  const compliance = complianceQuery.data;

  // Derive deltas + sparklines from monthlyTrends, gracefully handling empty data
  const sparks = useMemo(() => {
    const trends = monthlyTrends ?? [];
    const revenueSeries = trends.map((t) => Number(t?.revenue ?? 0));
    const expenseSeries = trends.map((t) => Number(t?.expenses ?? 0));
    // B2 (NM4): net profit includes other income, which is not part of revenue.
    const profitSeries = trends.map((t) => trendNetProfit(t));

    const pctChange = (series: number[]) => {
      if (series.length < 2) return undefined;
      const prev = series[series.length - 2];
      const curr = series[series.length - 1];
      if (!prev) return undefined;
      return ((curr - prev) / Math.abs(prev)) * 100;
    };

    return {
      revenue: {
        series: revenueSeries,
        delta: stats?.changes?.vsPrior?.revenue ?? pctChange(revenueSeries),
      },
      expenses: {
        series: expenseSeries,
        delta: stats?.changes?.vsPrior?.expenses ?? pctChange(expenseSeries),
      },
      profit: {
        series: profitSeries,
        delta: stats?.changes?.vsPrior?.netProfit ?? pctChange(profitSeries),
      },
    };
  }, [monthlyTrends, stats]);

  const monthLabel =
    stats && stats.period.preset !== "month"
      ? `${stats.period.from} – ${stats.period.to}`
      : new Date().toLocaleDateString(locale, { month: "long", year: "numeric" });
  const profit = stats?.netProfit ?? 0;
  const margin = stats?.margin ?? 0;
  const heroPeriodLabel =
    !stats || stats.period.preset === "month"
      ? ((t as any).netProfitThisMonth ?? "Net Profit · This Month")
      : `${t["dashboard.modelNetProfit"]} · ${
          stats.period.preset === "quarter"
            ? t["dashboard.modelThisQuarter"]
            : stats.period.preset === "ytd"
              ? t["dashboard.modelYearToDate"]
              : t["dashboard.modelCustomPeriod"]
        }`;

  return {
    t,
    locale,
    selectedCompanyId,
    companyName: selectedCompany?.name as string | undefined,
    company: selectedCompany as
      | { trnVatNumber?: string | null; baseCurrency?: string | null }
      | undefined,
    periodChoice,
    setPeriodChoice,
    periodQuery,
    stats,
    statsLoading,
    statsError,
    refetchStats,
    recentInvoices,
    invoiceSummary,
    invoicesLoading,
    hasJournalEntries,
    expenseData,
    expenseLoading,
    monthlyTrends,
    trendsLoading,
    compliance,
    complianceQuery,
    sparks,
    monthLabel,
    profit,
    margin,
    heroPeriodLabel,
  };
}

export type DashboardModel = ReturnType<typeof useCustomerDashboardModel>;
