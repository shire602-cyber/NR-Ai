// Insights (spec 3.11): pure routing, period and label helpers shared by the views, the Reports
// shell and the legacy /analytics redirect. No React, so unit tests import it directly.
import type { StatDelta } from "@/components/ui/stat-card";
import { formatPercentDelta } from "@/lib/format-money";
import { uaeToday } from "@shared/uae-date";

export const INSIGHTS_VIEWS = ["cash-flow", "ageing", "comparison", "budget"] as const;
export type InsightsView = (typeof INSIGHTS_VIEWS)[number];

export function insightsViewFromSearch(search: string): InsightsView {
  const view = new URLSearchParams(search).get("view");
  return (INSIGHTS_VIEWS as readonly string[]).includes(view ?? "")
    ? (view as InsightsView)
    : "cash-flow";
}

export function insightsHref(view: InsightsView): string {
  return `/reports?workspace=insights&view=${view}`;
}

export type ReportsMode = "reports" | "insights";

export function reportsModeFromSearch(search: string): ReportsMode {
  return new URLSearchParams(search).get("workspace") === "insights" ? "insights" : "reports";
}

/**
 * /analytics (and, through the App.tsx redirects, /advanced-analytics and /advanced-reports)
 * forwards to the matching Insights view. Usage telemetry ("overview") has no customer view.
 */
export function analyticsRedirectTarget(search: string): string {
  const params = new URLSearchParams(search);
  const view = params.get("view");
  const tab = params.get("tab");
  let target: InsightsView = "cash-flow";
  if (view === "advanced" && tab === "budget") target = "budget";
  if (view === "reports" && tab === "aging") target = "ageing";
  if (view === "reports" && tab === "comparison") target = "comparison";
  return insightsHref(target);
}

export type InsightsPeriod = "month" | "quarter" | "year";
export const INSIGHTS_PERIODS: InsightsPeriod[] = ["month", "quarter", "year"];

export interface IsoWindow {
  from: string;
  to: string;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** UAE calendar date parts of `now` (month 1-12); never the browser's local date. */
function uaeParts(now: Date): { y: number; m: number } {
  const [y, m] = uaeToday(now).split("-").map(Number);
  return { y, m };
}

/** Last day of month `m` (1-12), by UTC math. */
function lastDay(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** Current calendar month / quarter / year containing the UAE date of `now` (the server's windows). */
export function periodWindow(period: InsightsPeriod, now: Date = new Date()): IsoWindow {
  const { y, m } = uaeParts(now);
  if (period === "year") return { from: `${y}-01-01`, to: `${y}-12-31` };
  const first = period === "month" ? m : Math.floor((m - 1) / 3) * 3 + 1;
  const last = period === "month" ? m : first + 2;
  return { from: `${y}-${pad2(first)}-01`, to: `${y}-${pad2(last)}-${pad2(lastDay(y, last))}` };
}

/** Today's UAE calendar date, the date the server and the dashboard use. */
export function todayIso(now: Date = new Date()): string {
  return uaeToday(now);
}

/** First day of the month eleven months before the UAE month of `now`: the trailing-12-month chart window. */
export function trailingYearStart(now: Date = new Date()): string {
  const { y, m } = uaeParts(now);
  const idx = y * 12 + (m - 1) - 11;
  return `${Math.floor(idx / 12)}-${pad2((idx % 12) + 1)}-01`;
}

export interface ComparisonMetric {
  metric: string;
  current: number;
  previous: number;
  change: number;
  changePercent: number;
}

/** Server metric names (reports.routes buildComparison) -> catalog keys (G9). */
export const COMPARISON_METRIC_KEYS: Record<string, string> = {
  "Total Revenue": "analytics.metricRevenue",
  "Total Expenses": "analytics.metricExpenses",
  "Net Profit": "analytics.metricNetProfit",
  "Invoice Count": "analytics.metricInvoiceCount",
  "Avg Invoice Value": "analytics.metricAvgInvoice",
};

export const COUNT_METRICS = new Set(["Invoice Count"]);
/** Metrics where an increase is bad news (spec 2.7: expenses up = danger). */
const COST_METRICS = new Set(["Total Expenses"]);

/** Delta pill from the server's change / changePercent; tone by meaning, not by sign. */
export function comparisonDelta(metric: ComparisonMetric, context: string): StatDelta | undefined {
  if (!metric.previous) return undefined;
  const direction = metric.change > 0 ? "up" : metric.change < 0 ? "down" : "flat";
  const good = COST_METRICS.has(metric.metric) ? direction === "down" : direction === "up";
  return {
    label: formatPercentDelta(metric.changePercent),
    direction,
    tone: direction === "flat" ? "neutral" : good ? "positive" : "negative",
    context,
  };
}
