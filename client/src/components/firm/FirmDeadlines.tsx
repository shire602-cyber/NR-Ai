import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { Calendar, CheckCircle2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { LoadErrorState } from "@/components/ui/load-error-state";
import { formatDate } from "@/lib/format-date";
import { formatMessage, useTranslation } from "@/lib/i18n";

export type DeadlineStatus = "upcoming" | "due-soon" | "overdue";

interface Deadline {
  companyId: string;
  companyName: string;
  type: "vat" | "corporate-tax" | "audit";
  dueDate: string;
  daysTilDue: number;
  status: DeadlineStatus;
}

interface DeadlinesData {
  deadlines: Deadline[];
}

const DOT_COLORS: Record<string, string> = {
  healthy: "bg-success",
  "on-track": "bg-success",
  upcoming: "bg-success",
  attention: "bg-warning",
  "due-soon": "bg-warning",
  critical: "bg-destructive",
  overdue: "bg-destructive",
};

export function TrafficDot({ status }: { status: string }) {
  return (
    <span
      className={`inline-block w-2.5 h-2.5 rounded-full ${DOT_COLORS[status] ?? "bg-muted-foreground/30"}`}
      aria-hidden
    />
  );
}

export function DeadlineBadge({
  status,
  daysTilDue,
}: {
  status: DeadlineStatus;
  daysTilDue: number;
}) {
  const { t } = useTranslation();
  const n = Math.abs(daysTilDue);
  if (status !== "overdue" && daysTilDue === 0) {
    return (
      <Badge className="bg-warning-subtle text-warning-subtle-foreground border-warning/30">
        {t["firmOps.healthDueToday"]}
      </Badge>
    );
  }
  if (status === "overdue") {
    return (
      <Badge className="bg-danger-subtle text-danger-subtle-foreground border-destructive/30">
        {formatMessage(t["firmOps.healthDaysOverdue"], { n })}
      </Badge>
    );
  }
  if (status === "due-soon") {
    return (
      <Badge className="bg-warning-subtle text-warning-subtle-foreground border-warning/30">
        {formatMessage(t["firmOps.healthDueInDays"], { n })}
      </Badge>
    );
  }
  return <Badge variant="outline">{formatMessage(t["firmOps.healthInDays"], { n })}</Badge>;
}

/** Upcoming client deadlines (VAT), shared by the Command Centre Client health tab. */
export function FirmDeadlinesCard() {
  const { t, locale } = useTranslation();
  const { data, isError, error, refetch, isFetching } = useQuery<DeadlinesData>({
    queryKey: ["/api/firm/health/deadlines"],
  });
  const deadlines = data?.deadlines ?? [];

  return (
    <Card data-testid="firm-deadlines-card">
      <CardHeader>
        <CardTitle className="text-base flex items-center gap-2">
          <Calendar className="w-4 h-4" />
          {t.upcomingDeadlines}
        </CardTitle>
      </CardHeader>
      <CardContent>
        {isError ? (
          <LoadErrorState
            error={error}
            onRetry={() => void refetch()}
            retrying={isFetching}
            testId="firm-deadlines-load-error"
          />
        ) : deadlines.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-10 text-center">
            <CheckCircle2 className="w-8 h-8 text-success mb-2" />
            <p className="text-muted-foreground">{t.noDeadlines}</p>
          </div>
        ) : (
          <div className="space-y-2">
            {deadlines.map((dl, idx) => (
              <Link
                key={`${dl.companyId}-${dl.type}-${idx}`}
                className="flex items-center justify-between p-3 rounded-lg border hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring transition-colors"
                href={`/firm/clients/${dl.companyId}`}
              >
                <div className="flex items-center gap-3">
                  <TrafficDot status={dl.status} />
                  <div>
                    <p className="font-medium text-sm">{dl.companyName}</p>
                    <p className="text-xs text-muted-foreground">
                      {t["firmOps.healthDeadlineVat"]}
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-3">
                  <span className="text-sm text-muted-foreground">
                    {formatDate(dl.dueDate, locale)}
                  </span>
                  <DeadlineBadge status={dl.status} daysTilDue={dl.daysTilDue} />
                </div>
              </Link>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
