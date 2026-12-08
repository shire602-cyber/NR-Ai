import { pickNextDeadline } from "@/lib/next-deadline";
import { T } from "@/components/layout/T";
import { formatMessage, useTranslation } from "@/lib/i18n";
import { useQuery } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Link } from "wouter";
import { useCurrentUser } from "@/hooks/useCurrentUser";
import { useDefaultCompany } from "@/hooks/useDefaultCompany";
import { formatDate } from "@/lib/format";
import { ErrorState } from "@/components/ui/error-state";
import { LoadErrorState } from "@/components/ui/load-error-state";
import { StaleDataNotice } from "@/components/ui/stale-data-notice";
import { hasReadData, queryReadState, type QueryReadState } from "@/lib/queryReadState";
import { classifyLoadError } from "@/lib/loadError";

import {
  FileText,
  Upload,
  ShieldCheck,
  ListTodo,
  Activity,
  ArrowRight,
  BarChart3,
  FileArchive,
  ListChecks,
} from "lucide-react";

/** Offline and server failures can be fixed by a retry; forbidden and not-found cannot. */
function isRetryableLoadError(error: unknown): boolean {
  const kind = classifyLoadError(error);
  return kind === "offline" || kind === "server";
}

export default function ClientDashboard() {
  const { t, locale } = useTranslation();
  const { data: user } = useCurrentUser();
  const userName = user?.name || user?.email || t["dashboard.clientFallbackName"];
  const { companyId, companyListState, retryCompanyList } = useDefaultCompany();

  // Fetch documents count
  const documentsQuery = useQuery<any[]>({
    queryKey: ["/api/companies", companyId, "documents"],
    enabled: !!companyId,
  });

  // Compliance tasks feed both the deadline card and the pending-task count.
  const tasksQuery = useQuery<any[]>({
    queryKey: ["/api/companies", companyId, "compliance-tasks"],
    enabled: !!companyId,
  });

  // Fetch activity logs
  const activityQuery = useQuery<any[]>({
    queryKey: ["/api/companies", companyId, "journal"],
    enabled: !!companyId,
  });

  const reads = [documentsQuery, tasksQuery, activityQuery].map((query) => ({
    query,
    state: queryReadState(query),
  }));
  const [documentsState, tasksState, activityState] = reads.map((r) => r.state);
  const failedReads = reads.filter((r) => r.state === "error");
  const staleReads = reads.filter((r) => r.state === "stale");

  // Counts and lists exist only for data that actually loaded.
  const documents = hasReadData(documentsState) ? (documentsQuery.data ?? []) : [];
  const complianceTasks = hasReadData(tasksState) ? (tasksQuery.data ?? []) : [];
  const activityLogs = hasReadData(activityState) ? (activityQuery.data ?? []) : [];

  // Compute derived data
  const pendingTasks = complianceTasks.filter(
    (task: any) => task.status !== "completed" && task.status !== "cancelled"
  );

  const now = new Date();
  const oneWeekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const recentActivityItems = activityLogs.filter((item: any) => {
    const date = item.createdAt ? new Date(item.createdAt) : item.date ? new Date(item.date) : null;
    return date && date >= oneWeekAgo;
  });

  // Next open deadline by Dubai calendar day: due today and past-due tasks count.
  const next = pickNextDeadline(complianceTasks as any[]);
  const nextDeadline = next?.task;
  const daysUntilDeadline = next ? next.days : null;
  const deadlineOverdue = next?.overdue ?? false;

  // Compliance status badge color
  const getComplianceBadge = () => {
    if (!nextDeadline)
      return {
        color: "bg-success-subtle text-success border-success/30",
        label: t["pages.allClear"],
      };
    if (deadlineOverdue || (daysUntilDeadline !== null && daysUntilDeadline <= 7))
      return {
        color: "bg-danger-subtle text-destructive border-destructive/30",
        label: t["dashboard.clientUrgent"],
      };
    if (daysUntilDeadline !== null && daysUntilDeadline <= 30)
      return {
        color: "bg-warning-subtle text-warning border-warning/30",
        label: t["dashboard.clientUpcoming"],
      };
    return {
      color: "bg-success-subtle text-success border-success/30",
      label: t["pageLabels.onTrack"],
    };
  };

  const complianceBadge = getComplianceBadge();

  // Recent updates feed data
  const recentUpdates = activityLogs.slice(0, 5).map((item: any) => ({
    id: item.id,
    description: item.description || item.memo || t["dashboard.clientActivityLogged"],
    date: item.createdAt || item.date,
  }));

  /** A card figure: a skeleton while loading, a dash after a failed load, else the number. */
  const figure = (state: QueryReadState, value: number, testId: string) =>
    state === "pending" ? (
      <Skeleton className="h-8 w-16" />
    ) : (
      <div className="text-kpi font-semibold tabular-nums" data-testid={testId}>
        {hasReadData(state) ? value : "—"}
      </div>
    );

  if (!companyId) {
    if (companyListState === "error") {
      return <ErrorState onRetry={retryCompanyList} testId="client-dashboard-company-error" />;
    }
    if (companyListState === "loading" || companyListState === "waiting") {
      return (
        <div
          className="mx-auto w-full min-w-0 max-w-6xl space-y-stack"
          data-testid="client-dashboard-loading"
        >
          <Skeleton className="h-8 w-64 max-w-full" />
          <Skeleton className="h-32 w-full" />
        </div>
      );
    }
    return (
      <div className="p-6 text-muted-foreground" data-testid="client-dashboard-no-company">
        <T k="pages.noCompanySelected" />
      </div>
    );
  }

  return (
    <div className="mx-auto w-full min-w-0 max-w-6xl space-y-section">
      {failedReads.length > 0 && (
        <LoadErrorState
          compact
          error={
            (failedReads.find((r) => isRetryableLoadError(r.query.error)) ?? failedReads[0]).query
              .error
          }
          onRetry={() => failedReads.forEach((r) => void r.query.refetch())}
          testId="client-dashboard-load-error"
        />
      )}
      {staleReads.length > 0 && (
        <StaleDataNotice
          onRetry={() => staleReads.forEach((r) => void r.query.refetch())}
          testId="client-dashboard-stale"
        />
      )}

      <header className="min-w-0 rounded-2xl border border-border bg-card px-card py-6 shadow-card-soft lg:py-8">
        <h1 className="text-h2 text-foreground [overflow-wrap:anywhere] md:text-h1">
          <T k="pageLabels.welcomeBack" /> <bdi>{userName}</bdi>
        </h1>
        <p className="mt-2 max-w-2xl text-body text-muted-foreground">
          {t["clientDashboard.yourMuhasibAiClientPortal"]}
        </p>
      </header>

      {/* Summary Cards */}
      <div className="grid grid-cols-1 gap-stack sm:grid-cols-2 xl:grid-cols-4">
        {/* My Documents */}
        <Card className="min-w-0">
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2 gap-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              <T k="pageLabels.myDocuments" />
            </CardTitle>
            <div className="w-9 h-9 shrink-0 rounded-lg bg-info-subtle flex items-center justify-center">
              <Upload className="w-4 h-4 text-info" />
            </div>
          </CardHeader>
          <CardContent>
            {figure(documentsState, documents.length, "client-documents-count")}
            <p className="text-xs text-muted-foreground mt-1">{t["dashboard.clientDocsInVault"]}</p>
            <Button asChild variant="ghost" size="sm" className="mt-2 gap-1 px-0 text-primary">
              <Link href="/document-vault">
                <T k="pageLabels.viewAll" />
                <ArrowRight className="w-3 h-3 rtl:rotate-180" />
              </Link>
            </Button>
          </CardContent>
        </Card>

        {/* Compliance Status */}
        <Card className="min-w-0">
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2 gap-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              <T k="pageLabels.complianceStatus" />
            </CardTitle>
            <div className="w-9 h-9 shrink-0 rounded-lg bg-success-subtle flex items-center justify-center">
              <ShieldCheck className="w-4 h-4 text-success" />
            </div>
          </CardHeader>
          <CardContent>
            {tasksState === "pending" ? (
              <Skeleton className="h-8 w-full" />
            ) : tasksState === "error" ? (
              <div className="text-sm font-semibold">—</div>
            ) : nextDeadline ? (
              <>
                <div className="text-sm font-semibold">
                  {nextDeadline.title || t["dashboard.clientUpcomingDeadline"]}
                </div>
                <p className="text-xs text-muted-foreground mt-1">
                  {deadlineOverdue
                    ? formatMessage(t["dashboard.clientOverdueByDays"], {
                        count: Math.abs(daysUntilDeadline ?? 0),
                      })
                    : daysUntilDeadline === 0
                      ? t["dashboard.clientDueToday"]
                      : formatMessage(t["dashboard.clientDueInDays"], {
                          count: daysUntilDeadline ?? 0,
                        })}
                </p>
              </>
            ) : (
              <div className="text-sm font-semibold">
                <T k="pageLabels.noUpcomingDeadlines" />
              </div>
            )}
            {hasReadData(tasksState) && (
              <Badge variant="outline" className={`mt-2 text-xs ${complianceBadge.color}`}>
                {complianceBadge.label}
              </Badge>
            )}
          </CardContent>
        </Card>

        {/* Pending Tasks */}
        <Card className="min-w-0">
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2 gap-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              <T k="pageLabels.pendingTasks" />
            </CardTitle>
            <div className="w-9 h-9 shrink-0 rounded-lg bg-warning-subtle flex items-center justify-center">
              <ListTodo className="w-4 h-4 text-warning" />
            </div>
          </CardHeader>
          <CardContent>
            {figure(tasksState, pendingTasks.length, "client-tasks-count")}
            <p className="text-xs text-muted-foreground mt-1">
              {t["dashboard.clientTasksIncomplete"]}
            </p>
            <Button asChild variant="ghost" size="sm" className="mt-2 gap-1 px-0 text-primary">
              <Link href="/compliance-calendar">
                <T k="pageLabels.viewTasks" />
                <ArrowRight className="w-3 h-3 rtl:rotate-180" />
              </Link>
            </Button>
          </CardContent>
        </Card>

        {/* Recent Activity */}
        <Card className="min-w-0">
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2 gap-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              <T k="pages.recentActivity" />
            </CardTitle>
            <div className="w-9 h-9 shrink-0 rounded-lg bg-chart-5/10 flex items-center justify-center">
              <Activity className="w-4 h-4 text-chart-5" />
            </div>
          </CardHeader>
          <CardContent>
            {figure(activityState, recentActivityItems.length, "client-activity-count")}
            <p className="text-xs text-muted-foreground mt-1">
              {t["dashboard.clientItemsThisWeek"]}
            </p>
          </CardContent>
        </Card>
      </div>

      {/* Quick Actions */}
      <div>
        <h2 className="mb-4 text-h3 text-foreground">
          <T k="pageLabels.quickActions" />
        </h2>
        <div className="grid grid-cols-1 gap-stack sm:grid-cols-2 xl:grid-cols-4">
          {[
            {
              href: "/document-vault",
              icon: Upload,
              label: t["pages.uploadDocument"],
            },
            {
              href: "/reports",
              icon: BarChart3,
              label: t["onboarding.step.reports.action"],
            },
            {
              href: "/tax-return-archive",
              icon: FileArchive,
              label: t["pageLabels.viewTaxReturns"],
            },
            {
              href: "/task-center",
              icon: ListChecks,
              label: t["pageLabels.openTaskCenter"],
            },
          ].map(({ href, icon: Icon, label }) => (
            <Link
              key={href}
              href={href}
              className="group flex min-w-0 items-center gap-3 rounded-xl border border-border bg-card p-4 text-small font-medium text-foreground transition-colors hover:border-border-strong hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-secondary text-foreground">
                <Icon className="size-4" aria-hidden />
              </span>
              <span className="min-w-0">{label}</span>
              <ArrowRight
                className="ms-auto size-4 shrink-0 text-muted-foreground rtl:rotate-180"
                aria-hidden
              />
            </Link>
          ))}
        </div>
      </div>

      {/* Recent Updates Feed */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-lg">
            <Activity className="w-5 h-5" />
            <T k="pageLabels.recentUpdates" />
          </CardTitle>
        </CardHeader>
        <CardContent>
          {activityState === "pending" ? (
            <div className="space-y-3">
              {[1, 2, 3].map((i) => (
                <Skeleton key={i} className="h-12 w-full" />
              ))}
            </div>
          ) : activityState === "error" ? (
            <p className="text-center py-8 text-muted-foreground">—</p>
          ) : recentUpdates.length > 0 ? (
            <div className="space-y-3">
              {recentUpdates.map((update: any) => (
                <div
                  key={update.id}
                  className="flex items-center gap-3 border-b border-border py-3 last:border-0"
                >
                  <div className="w-8 h-8 rounded-full bg-primary/10 flex items-center justify-center flex-shrink-0">
                    <FileText className="w-4 h-4 text-primary" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium [overflow-wrap:anywhere]">
                      {update.description}
                    </p>
                    {update.date && (
                      <p className="text-xs text-muted-foreground">
                        {formatDate(update.date, locale)}
                      </p>
                    )}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="text-center py-8 text-muted-foreground">
              <Activity className="w-10 h-10 mx-auto mb-2 opacity-50" />
              <p className="text-sm">
                <T k="pageLabels.noRecentUpdatesYet" />
              </p>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
