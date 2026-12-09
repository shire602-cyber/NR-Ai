import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { StatCard } from "@/components/ui/stat-card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatInteger, formatPercent } from "@/lib/format";
import { useTranslation } from "@/lib/i18n";

// Response shapes of the internal growth read endpoints (platform admin only; the API enforces
// access). Declared here so no value is imported from @shared/schema.
interface Drilldown {
  total: number;
  byOriginalSource: Array<{ source: string; prospects: number; byStage: Record<string, number> }>;
  byAssist: Array<{ source: string; prospects: number }>;
}
interface TaskTotal {
  total: number;
}
type FounderVal = { state: "ok"; value: number } | { state: "unavailable" };
interface FounderRow {
  month: string;
  plan: { grossTotal: number } | null;
  actual: { newActivations: FounderVal; net: FounderVal };
}
interface FounderView {
  rows: FounderRow[];
}

const STAGES = [
  "new",
  "qualified",
  "demo_held",
  "scoped",
  "accepted",
  "payment_cleared",
  "activated",
  "lost",
];
const PERIODS = [1, 3, 6, 12];

/** Shown wherever the API cannot give a value: never 0. */
const DASH = "-";

function monthKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

function periodRange(months: number, now = new Date()): { from: string; to: string } {
  const start = new Date(now.getFullYear(), now.getMonth() - (months - 1), 1);
  return { from: monthKey(start), to: monthKey(now) };
}

/** Sum of one value per row; "-" (null) as soon as any row has none. */
function sumOrNull(values: Array<number | null>): number | null {
  if (!values.length || values.some((v) => v === null)) return null;
  return (values as number[]).reduce((a, b) => a + b, 0);
}

const okValue = (v: FounderVal | undefined): number | null => (v?.state === "ok" ? v.value : null);

/** Founder growth dashboard: funnel, tasks and plan-vs-actual, read-only over the internal API. */
export default function GrowthDashboard() {
  const { t, locale } = useTranslation();
  const [months, setMonths] = useState(3);
  const { from, to } = periodRange(months);

  const drill = useQuery<Drilldown>({ queryKey: [`/api/internal/growth/prospects/drilldown`] });
  const overdue = useQuery<TaskTotal>({
    queryKey: [`/api/internal/growth/tasks?due=overdue&limit=1`],
  });
  const today = useQuery<TaskTotal>({ queryKey: [`/api/internal/growth/tasks?due=today&limit=1`] });
  const founder = useQuery<FounderView>({
    queryKey: [`/api/internal/growth/founder?from=${from}&to=${to}`],
  });

  const num = (n: number | null | undefined) =>
    typeof n === "number" ? formatInteger(n, locale) : DASH;

  const d = drill.data;
  const stageTotals: Record<string, number> = {};
  for (const s of d?.byOriginalSource ?? []) {
    for (const [stage, n] of Object.entries(s.byStage)) {
      stageTotals[stage] = (stageTotals[stage] ?? 0) + n;
    }
  }
  const enquiries = d?.byOriginalSource.find((s) => s.source === "inbound_form")?.prospects;
  const activated = d ? (stageTotals.activated ?? 0) : null;
  const conversion =
    d && d.total > 0 && activated !== null ? formatPercent(activated / d.total, locale) : DASH;

  const rows = founder.data?.rows ?? [];
  const actualActivations = sumOrNull(rows.map((r) => okValue(r.actual?.newActivations)));
  const planActivations = sumOrNull(rows.map((r) => r.plan?.grossTotal ?? null));
  const netActivations = sumOrNull(rows.map((r) => okValue(r.actual?.net)));

  const loading = drill.isLoading || overdue.isLoading || today.isLoading || founder.isLoading;

  return (
    <div className="grid gap-6" data-testid="growth-dashboard">
      <div className="flex flex-wrap items-center gap-3">
        <label htmlFor="growth-period" className="text-caption">
          {t["growthDash.period"]}
        </label>
        <Select value={String(months)} onValueChange={(value) => setMonths(Number(value))}>
          <SelectTrigger
            id="growth-period"
            className="w-48"
            aria-label={t["growthDash.period"]}
            data-testid="growth-period"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {PERIODS.map((m) => (
              <SelectItem key={m} value={String(m)}>
                {t["growthDash.periodMonths"].replace("{n}", formatInteger(m, locale))}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {loading ? (
        <Skeleton className="h-24 w-full" />
      ) : (
        <>
          <section className="grid gap-3">
            <h2 className="text-lg font-semibold">{t["growthDash.pipeline"]}</h2>
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
              <StatCard
                label={t["growthDash.totalProspects"]}
                value={num(d?.total)}
                testId="stat-total"
              />
              <StatCard
                label={t["growthDash.enquiries"]}
                value={num(enquiries)}
                hint={t["growthDash.enquiriesHint"]}
                testId="stat-enquiries"
              />
              <StatCard
                label={t["growthDash.conversion"]}
                value={conversion}
                hint={t["growthDash.conversionHint"]}
                testId="stat-conversion"
              />
              <StatCard
                label={t["growthDash.tasksToday"]}
                value={num(today.data?.total)}
                hint={t["growthDash.tasksTodayHint"]}
                testId="stat-tasks-today"
              />
              <StatCard
                label={t["growthDash.tasksOverdue"]}
                value={num(overdue.data?.total)}
                testId="stat-tasks-overdue"
              />
              <StatCard
                label={t["growthDash.actual"]}
                value={num(actualActivations)}
                hint={`${t["growthDash.activations"]} (${from} - ${to})`}
                testId="stat-actual"
              />
              <StatCard
                label={t["growthDash.plan"]}
                value={num(planActivations)}
                hint={`${t["growthDash.activations"]} (${from} - ${to})`}
                testId="stat-plan"
              />
              <StatCard
                label={t["growthDash.net"]}
                value={num(netActivations)}
                hint={`${t["growthDash.activations"]} (${from} - ${to})`}
                testId="stat-net"
              />
            </div>
          </section>

          <section className="grid gap-3">
            <h2 className="text-lg font-semibold">{t["growthDash.byStage"]}</h2>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t["growthAdmin.col.stage"]}</TableHead>
                  <TableHead className="text-end">{t["growthDash.prospects"]}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {STAGES.map((s) => (
                  <TableRow key={s} data-testid={`stage-row-${s}`}>
                    <TableCell>{t[`growthAdmin.stage.${s}`]}</TableCell>
                    <TableCell className="text-end tabular-nums">
                      {d ? num(stageTotals[s] ?? 0) : DASH}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </section>

          <section className="grid gap-3">
            <h2 className="text-lg font-semibold">{t["growthDash.bySource"]}</h2>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t["growthAdmin.col.source"]}</TableHead>
                  <TableHead className="text-end">{t["growthDash.original"]}</TableHead>
                  <TableHead className="text-end">{t["growthDash.assist"]}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {(d?.byOriginalSource ?? []).map((s) => (
                  <TableRow key={s.source} data-testid={`source-row-${s.source}`}>
                    <TableCell>{t[`growthAdmin.source.${s.source}`] ?? s.source}</TableCell>
                    <TableCell className="text-end tabular-nums">{num(s.prospects)}</TableCell>
                    <TableCell className="text-end tabular-nums">
                      {num(d?.byAssist.find((a) => a.source === s.source)?.prospects)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </section>
        </>
      )}
    </div>
  );
}
