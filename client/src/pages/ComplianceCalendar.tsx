import { uaeTodayAsLocalDate } from "@/lib/uae-calendar";
import { PageHeader } from "@/components/ui/page-header";
import { dateFnsOptions } from "@/lib/date-locale";
import { displayObligationTitle, formatDate, parseCalendarDate } from "@/lib/format-date";
import { lazy, Suspense, useState, useMemo } from "react";
import { useLocation, useSearch } from "wouter";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { LoadErrorState } from "@/components/ui/load-error-state";
import { StatusBadge } from "@/components/ui/status-badge";
import { useQuery } from "@tanstack/react-query";
import {
  format,
  startOfMonth,
  endOfMonth,
  eachDayOfInterval,
  isSameMonth,
  isSameDay,
  addMonths,
  subMonths,
  isBefore,
  differenceInDays,
} from "date-fns";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { ScrollArea } from "@/components/ui/scroll-area";
import { useTranslation, formatMessage } from "@/lib/i18n";
import { useDefaultCompany } from "@/hooks/useDefaultCompany";
import type { CalendarObligation, ComplianceTask } from "@/pages/TaskCenter";
import {
  ChevronLeft,
  ChevronRight,
  AlertTriangle,
  CheckCircle2,
  Clock,
  FileText,
  Receipt,
  Building2,
  CreditCard,
} from "lucide-react";

/** Generated + manual obligations from /compliance-calendar (W4-A, R08-21). */
interface ComplianceObligation extends CalendarObligation {
  eventType: string;
  daysUntilDue: number;
}

function obligationCategory(o: Pick<ComplianceObligation, "obligationType" | "eventType">) {
  switch (o.obligationType ?? o.eventType) {
    case "vat_return":
    case "vat_filing":
      return "vat_filing";
    case "corporate_tax_return":
    case "ct_registration":
    case "corporate_tax_filing":
      return "corporate_tax";
    case "wps_payroll":
    case "excise_return":
      return "payment";
    default:
      return "other";
  }
}

const CATEGORY_ICONS: Record<string, any> = {
  vat_filing: Receipt,
  corporate_tax: Building2,
  payment: CreditCard,
  document_upload: FileText,
  review: CheckCircle2,
  other: Clock,
};

const LEGEND_LABELS: Record<string, { en: string; ar: string }> = {
  vat_filing: { en: "VAT filing", ar: "إقرار ضريبة القيمة المضافة" },
  corporate_tax: { en: "Corporate tax", ar: "ضريبة الشركات" },
  payment: { en: "Payment", ar: "دفع" },
  document_upload: { en: "Document upload", ar: "رفع مستند" },
  review: { en: "Review", ar: "مراجعة" },
  other: { en: "Other", ar: "أخرى" },
};

const CATEGORY_COLORS: Record<string, string> = {
  vat_filing: "bg-info-subtle text-info-subtle-foreground ",
  corporate_tax: "bg-chart-5/10 text-chart-5 ",
  payment: "bg-success-subtle text-success-subtle-foreground ",
  document_upload: "bg-warning-subtle text-warning-subtle-foreground ",
  review: "bg-info-subtle text-info-subtle-foreground ",
  other: "bg-muted text-foreground ",
};

const TaskListPanel = lazy(() =>
  import("@/pages/TaskCenter").then((m) => ({ default: m.TaskListPanel }))
);

export default function ComplianceCalendar() {
  const search = useSearch();
  const [, navigate] = useLocation();
  const view = new URLSearchParams(search).get("view") === "list" ? "list" : "calendar";
  const { t, locale } = useTranslation();
  const { companyId, isLoading: isLoadingCompany } = useDefaultCompany();
  const [currentDate, setCurrentDate] = useState(() => uaeTodayAsLocalDate());
  const [selectedDate, setSelectedDate] = useState<Date | null>(null);

  // The only observers of both sources: the List view gets the data as props.
  const tasksQuery = useQuery<ComplianceTask[]>({
    queryKey: ["/api/companies", companyId, "compliance-tasks"],
    enabled: !!companyId,
  });

  // Generated obligations: VAT by stagger, CT 9 months after year end, UBO,
  // licence, excise, e-invoicing and WPS. Status follows the return state.
  const obligationsQuery = useQuery<ComplianceObligation[]>({
    queryKey: ["/api/companies", companyId, "compliance-calendar"],
    enabled: !!companyId,
  });
  const tasks = tasksQuery.data;
  const obligations = obligationsQuery.data;

  // Nothing may be reported as empty (or totalled) until both sources have succeeded.
  const sourcesPaused =
    tasksQuery.fetchStatus === "paused" || obligationsQuery.fetchStatus === "paused";
  const sourcesReady = !sourcesPaused && tasksQuery.isSuccess && obligationsQuery.isSuccess;
  const sourcesLoading = tasksQuery.isLoading || obligationsQuery.isLoading;
  const progressText = sourcesPaused
    ? t["complianceCalendar.refreshPaused"]
    : sourcesLoading
      ? t["complianceCalendar.stillLoading"]
      : null;
  const notReadyText = progressText ?? t["complianceCalendar.deadlinesIncomplete"];

  const monthStart = startOfMonth(currentDate);
  const monthEnd = endOfMonth(currentDate);
  const daysInMonth = eachDayOfInterval({ start: monthStart, end: monthEnd });

  const startPadding = monthStart.getDay();
  const paddedDays = [...Array(startPadding).fill(null), ...daysInMonth];

  const allEvents = useMemo(() => {
    const events: Array<{
      id: string;
      date: Date;
      title: string;
      category: string;
      status: string | null;
      type: "task" | "obligation";
    }> = [];

    tasks?.forEach((task) => {
      events.push({
        id: task.id,
        date: parseCalendarDate(task.dueDate),
        title: displayObligationTitle(
          locale === "ar" && task.titleAr ? task.titleAr : task.title,
          locale
        ),
        category: task.category,
        status: task.status,
        type: "task",
      });
    });

    obligations?.forEach((o) => {
      if (o.status === "dismissed") return;
      events.push({
        id: o.id,
        date: parseCalendarDate(o.dueDate),
        title: displayObligationTitle(locale === "ar" && o.titleAr ? o.titleAr : o.title, locale),
        category: obligationCategory(o),
        status: o.status,
        type: "obligation",
      });
    });

    return events;
  }, [tasks, obligations, locale]);

  const getEventsForDate = (date: Date) => {
    return allEvents.filter((event) => isSameDay(event.date, date));
  };

  const selectedDateEvents = selectedDate ? getEventsForDate(selectedDate) : [];

  const upcomingEvents = useMemo(() => {
    const now = uaeTodayAsLocalDate();
    return allEvents
      .filter((e) => !isBefore(e.date, now) && differenceInDays(e.date, now) <= 30)
      .sort((a, b) => a.date.getTime() - b.date.getTime())
      .slice(0, 10);
  }, [allEvents]);

  const overdueEvents = useMemo(() => {
    const now = uaeTodayAsLocalDate();
    return allEvents
      .filter((e) => isBefore(e.date, now) && e.status !== "completed")
      .sort((a, b) => b.date.getTime() - a.date.getTime());
  }, [allEvents]);

  const statusLabel = (status: string) => {
    const key = `complianceCalendar.status.${status}`;
    return t[key] && t[key] !== key ? t[key] : status.replace(/_/g, " ");
  };

  // No skeleton for the sources: one slow request must not hide the other's rows.
  if (isLoadingCompany) {
    return (
      <div className="space-y-6">
        <Skeleton className="h-8 w-64" />
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <Skeleton className="h-96 lg:col-span-2" />
          <Skeleton className="h-96" />
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow={t["complianceCalendar.eyebrow"]}
        title={locale === "ar" ? "تقويم الامتثال" : t["pages.complianceCalendar2"]}
        description={
          locale === "ar"
            ? "عرض جميع المواعيد النهائية للضرائب والامتثال"
            : t["complianceCalendar.viewAllTaxAndCompliance"]
        }
      />

      <Tabs
        value={view}
        onValueChange={(v) =>
          navigate(v === "list" ? "/compliance-calendar?view=list" : "/compliance-calendar", {
            replace: true,
          })
        }
      >
        <TabsList>
          <TabsTrigger value="calendar" data-testid="tab-compliance-calendar">
            {t["complianceCalendar.viewCalendar"]}
          </TabsTrigger>
          <TabsTrigger value="list" data-testid="tab-compliance-list">
            {t["complianceCalendar.viewList"]}
          </TabsTrigger>
        </TabsList>
      </Tabs>

      {tasksQuery.isError && (
        <LoadErrorState
          compact
          error={tasksQuery.error}
          onRetry={() => void tasksQuery.refetch()}
          title={
            tasksQuery.isLoadingError
              ? t["complianceCalendar.loadErrorTitle"]
              : t["complianceCalendar.tasksRefreshErrorTitle"]
          }
          testId="compliance-calendar-error"
        />
      )}
      {obligationsQuery.isError && (
        <LoadErrorState
          compact
          error={obligationsQuery.error}
          onRetry={() => void obligationsQuery.refetch()}
          title={
            obligationsQuery.isLoadingError
              ? t["complianceCalendar.obligationsErrorTitle"]
              : t["complianceCalendar.obligationsRefreshErrorTitle"]
          }
          testId="compliance-calendar-obligations-error"
        />
      )}
      <p
        role="status"
        data-testid="compliance-sources-status"
        className={progressText ? "text-sm text-muted-foreground" : "sr-only"}
      >
        {progressText}
      </p>

      {view === "list" ? (
        <Suspense fallback={<Skeleton className="h-96 w-full" />}>
          <TaskListPanel
            manualTasks={tasks}
            obligations={obligations}
            companyId={companyId}
            ready={sourcesReady}
          />
        </Suspense>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <Card className="lg:col-span-2">
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
              <div className="flex min-w-0 items-center gap-2 sm:gap-4">
                <Button
                  variant="outline"
                  size="icon"
                  className="shrink-0"
                  aria-label={t["complianceCalendar.previousMonth"]}
                  onClick={() => setCurrentDate(subMonths(currentDate, 1))}
                >
                  <ChevronLeft className="h-4 w-4 rtl:-scale-x-100" aria-hidden />
                </Button>
                <h2 className="text-lg font-semibold">
                  {format(currentDate, "MMMM yyyy", dateFnsOptions(locale))}
                </h2>
                <Button
                  variant="outline"
                  size="icon"
                  className="shrink-0"
                  aria-label={t["complianceCalendar.nextMonth"]}
                  onClick={() => setCurrentDate(addMonths(currentDate, 1))}
                >
                  <ChevronRight className="h-4 w-4 rtl:-scale-x-100" aria-hidden />
                </Button>
              </div>
              {/* Sweep: already on this month, "Today" has nothing to do. */}
              <Button
                variant="outline"
                onClick={() => setCurrentDate(uaeTodayAsLocalDate())}
                disabled={isSameMonth(currentDate, uaeTodayAsLocalDate())}
              >
                {t["complianceCalendar.today"]}
              </Button>
            </CardHeader>
            {/* Spec 3.12: the legend lives with the calendar it explains. */}
            <ul className="flex flex-wrap gap-x-4 gap-y-1 px-6 pb-2 text-caption text-muted-foreground">
              {Object.entries(CATEGORY_COLORS).map(([key, color]) => (
                <li key={key} className="flex items-center gap-1.5">
                  <span aria-hidden className={`inline-block h-2.5 w-2.5 rounded-sm ${color}`} />
                  {locale === "ar" ? LEGEND_LABELS[key].ar : LEGEND_LABELS[key].en}
                </li>
              ))}
            </ul>
            <CardContent>
              <div className="grid grid-cols-7 gap-1 mb-2">
                {[0, 1, 2, 3, 4, 5, 6]
                  .map((dayIndex) =>
                    format(new Date(2024, 0, 7 + dayIndex), "EEE", dateFnsOptions(locale))
                  )
                  .map((day) => (
                    <div
                      key={day}
                      className="text-center text-sm font-medium text-muted-foreground py-2"
                    >
                      {day}
                    </div>
                  ))}
              </div>
              <div className="grid grid-cols-7 gap-1">
                {paddedDays.map((day, index) => {
                  if (!day) {
                    return <div key={`empty-${index}`} className="h-24" />;
                  }

                  const events = getEventsForDate(day);
                  const _hasEvents = events.length > 0;
                  const hasOverdue = events.some(
                    (e) => e.status !== "completed" && isBefore(e.date, uaeTodayAsLocalDate())
                  );
                  const isSelected = selectedDate && isSameDay(day, selectedDate);

                  return (
                    <button
                      key={day.toISOString()}
                      type="button"
                      aria-label={formatDate(day, locale)}
                      aria-pressed={Boolean(isSelected)}
                      className={`relative flex h-24 min-w-0 flex-col items-stretch rounded-md border p-1 text-start transition-colors hover-elevate ${
                        !isSameMonth(day, currentDate) ? "opacity-50" : ""
                      } ${isSameDay(day, uaeTodayAsLocalDate()) ? "border-primary bg-primary/5" : ""} ${
                        isSelected ? "ring-2 ring-primary" : ""
                      }`}
                      onClick={() => setSelectedDate(day)}
                    >
                      <span
                        className={`text-sm font-medium ${isSameDay(day, uaeTodayAsLocalDate()) ? "text-primary" : ""}`}
                      >
                        {format(day, "d")}
                      </span>
                      <span className="mt-1 space-y-0.5 overflow-hidden">
                        {events.slice(0, 2).map((event) => {
                          const Icon = CATEGORY_ICONS[event.category] || Clock;
                          return (
                            <span
                              key={event.id}
                              title={event.title}
                              className={`block truncate rounded px-1 py-0.5 text-xs ${CATEGORY_COLORS[event.category] ?? CATEGORY_COLORS.other}`}
                            >
                              <Icon className="me-1 inline-block h-3 w-3" aria-hidden />
                              <bdi>{event.title}</bdi>
                            </span>
                          );
                        })}
                        {events.length > 2 && (
                          <span className="block truncate px-1 text-xs text-muted-foreground">
                            {formatMessage(t["complianceCalendar.moreEvents"], {
                              count: events.length - 2,
                            })}
                          </span>
                        )}
                      </span>
                      {hasOverdue && (
                        <AlertTriangle
                          className="absolute end-1 top-1 h-3 w-3 text-destructive"
                          aria-hidden
                        />
                      )}
                    </button>
                  );
                })}
              </div>
            </CardContent>
          </Card>

          {/* Flex gap (not space-y): the hidden, absolutely positioned status adds no gap. */}
          <div className="flex min-w-0 flex-col gap-6">
            {/* Always mounted, so screen readers announce each selection's empty-day text. */}
            <div
              role="status"
              data-testid="compliance-day-status"
              className={
                selectedDate && selectedDateEvents.length === 0
                  ? "rounded-md border bg-card p-4 text-sm text-muted-foreground"
                  : "sr-only"
              }
            >
              {selectedDate && selectedDateEvents.length === 0
                ? `${formatDate(selectedDate, locale)}: ${
                    sourcesReady ? t["complianceCalendar.noEventsOnDay"] : notReadyText
                  }`
                : ""}
            </div>
            {selectedDate && selectedDateEvents.length > 0 && (
              <Card>
                <CardHeader>
                  <CardTitle className="text-sm">
                    {format(selectedDate, "EEEE", dateFnsOptions(locale))}
                    {locale === "ar" ? "، " : ", "}
                    {formatDate(selectedDate, locale)}
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <ScrollArea className="h-48">
                    <div className="space-y-2">
                      {selectedDateEvents.map((event) => {
                        const Icon = CATEGORY_ICONS[event.category] || Clock;
                        return (
                          <div
                            key={event.id}
                            className={`p-2 rounded-md ${CATEGORY_COLORS[event.category] ?? CATEGORY_COLORS.other}`}
                          >
                            <div className="flex items-center gap-2">
                              <Icon className="w-4 h-4" />
                              <span className="font-medium text-sm">{event.title}</span>
                            </div>
                            {event.status && (
                              <Badge
                                variant="outline"
                                className="mt-1 text-xs"
                                data-testid="compliance-event-status"
                              >
                                {statusLabel(event.status)}
                              </Badge>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </ScrollArea>
                </CardContent>
              </Card>
            )}

            <Card>
              <CardHeader>
                <CardTitle className="text-sm flex items-center gap-2">
                  <Clock className="w-4 h-4" />
                  {locale === "ar" ? "المواعيد القادمة" : t["complianceCalendar.upcomingDeadlines"]}
                </CardTitle>
                <CardDescription>{t["complianceCalendar.next30Days"]}</CardDescription>
              </CardHeader>
              <CardContent>
                <ScrollArea className="h-64">
                  {upcomingEvents.length === 0 ? (
                    <div
                      className="text-center py-4 text-muted-foreground"
                      data-testid="compliance-upcoming-empty"
                    >
                      {sourcesReady ? (
                        <CheckCircle2 className="w-8 h-8 mx-auto mb-2 opacity-50" aria-hidden />
                      ) : (
                        <Clock className="w-8 h-8 mx-auto mb-2 opacity-50" aria-hidden />
                      )}
                      <p className="text-sm">
                        {!sourcesReady
                          ? notReadyText
                          : allEvents.length === 0
                            ? t["complianceCalendar.noDeadlinesYet"]
                            : locale === "ar"
                              ? "لا توجد مواعيد قادمة"
                              : t["pageLabels.noUpcomingDeadlines"]}
                      </p>
                    </div>
                  ) : (
                    <div className="space-y-3">
                      {upcomingEvents.map((event) => {
                        const Icon = CATEGORY_ICONS[event.category] || Clock;
                        const daysLeft = differenceInDays(event.date, uaeTodayAsLocalDate());
                        return (
                          <div
                            key={event.id}
                            className="flex items-start gap-3 p-2 rounded-md border"
                          >
                            <div
                              className={`p-2 rounded-md ${CATEGORY_COLORS[event.category] ?? CATEGORY_COLORS.other}`}
                            >
                              <Icon className="w-4 h-4" />
                            </div>
                            <div className="flex-1 min-w-0">
                              <p className="font-medium text-sm truncate">{event.title}</p>
                              <p className="text-xs text-muted-foreground">
                                {formatDate(event.date, locale)}
                              </p>
                            </div>
                            <Badge
                              variant={daysLeft <= 7 ? "destructive" : "secondary"}
                              className="text-xs"
                            >
                              {daysLeft === 0
                                ? t["complianceCalendar.today"]
                                : formatMessage(t["complianceCalendar.daysShort"], {
                                    count: daysLeft,
                                  })}
                            </Badge>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </ScrollArea>
              </CardContent>
            </Card>

            {overdueEvents.length > 0 && (
              <Card>
                <CardHeader>
                  <CardTitle className="text-sm flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4 text-danger" aria-hidden />
                    {t["complianceCalendar.overdue"]}
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <ScrollArea className="h-32">
                    <div className="space-y-2">
                      {overdueEvents.map((event) => (
                        <div
                          key={event.id}
                          className="flex items-center justify-between gap-2 border-b border-border/70 py-2 last:border-b-0"
                        >
                          <span className="text-sm font-medium truncate">{event.title}</span>
                          <StatusBadge tone="danger" className="shrink-0 text-xs">
                            {formatMessage(t["complianceCalendar.daysAgo"], {
                              count: Math.abs(differenceInDays(event.date, uaeTodayAsLocalDate())),
                            })}
                          </StatusBadge>
                        </div>
                      ))}
                    </div>
                  </ScrollArea>
                </CardContent>
              </Card>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
