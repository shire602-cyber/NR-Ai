import { Button } from "@/components/ui/button";
import { useDisabledFeatures } from "@/hooks/useDisabledFeatures";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { BarChart3, BookOpen, FileText, MoreHorizontal, Receipt, Sparkles } from "lucide-react";
import { Link } from "wouter";
import { formatDateRange } from "@/lib/format-date";
import { currencyLabel } from "@/lib/format-money";
import { useReadOnlyPlanCta } from "@/hooks/useReadOnlyPlanCta";
import { PeriodSelector } from "./PeriodSelector";
import { NeedsYouStrip } from "./NeedsYouStrip";
import type { DashboardModel } from "./useCustomerDashboardModel";

export function DashboardHero({ m, empty = false }: { m: DashboardModel; empty?: boolean }) {
  const { t, locale, stats, periodChoice, setPeriodChoice } = m;
  const companyName = m.companyName;
  const tt = t as Record<string, string>;
  const disabledFeatures = useDisabledFeatures();
  const planCta = useReadOnlyPlanCta();
  const currency = currencyLabel(m.company?.baseCurrency?.trim(), locale);
  const range = stats ? formatDateRange(stats.period.from, stats.period.to, locale) : "";

  return (
    <header className="min-w-0 space-y-stack">
      <div
        className="min-w-0 rounded-2xl border border-border bg-card shadow-card-soft"
        data-testid="dashboard-hero-panel"
      >
        <div className="flex flex-col gap-stack px-card py-6 lg:flex-row lg:items-center lg:justify-between lg:gap-8 lg:py-8">
          <div className="min-w-0">
            <h1
              className="text-h2 text-foreground md:text-h1"
              dir="auto"
              data-testid="dashboard-title"
            >
              {tt["dashboard.overviewTitle"]}
            </h1>
            <p
              className="mt-2 text-small leading-relaxed text-muted-foreground [overflow-wrap:anywhere]"
              data-testid="dashboard-period-summary"
            >
              {range ? (
                <>
                  {/* On phones the company name is already in the top bar. */}
                  {companyName ? (
                    <span className="hidden sm:inline">
                      <bdi className="font-medium text-foreground">{companyName}</bdi>
                      {" · "}
                    </span>
                  ) : null}
                  {`${range} · ${currency}`}
                </>
              ) : (
                <span className="invisible">—</span>
              )}
            </p>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-2 lg:justify-end">
            <Button asChild variant="outline" size="lg" data-testid="button-quick-receipt">
              <Link href="/receipts">
                <Receipt aria-hidden />
                {(t as any).scanReceipt ?? t["dashboard.quickScanReceipt"]}
              </Link>
            </Button>
            <Button
              asChild
              size="lg"
              className="min-w-0 max-w-full whitespace-normal"
              data-testid="button-quick-invoice"
            >
              <Link href={planCta?.href ?? "/invoices?new=1"}>
                <FileText aria-hidden />
                {planCta?.label ?? (t as any).newInvoice ?? t["dashboardHero.newInvoice"]}
              </Link>
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className="text-muted-foreground hover:text-foreground"
                  aria-label={tt["dashboard.moreActions"]}
                  title={tt["dashboard.moreActions"]}
                  data-testid="button-dashboard-more-actions"
                >
                  <MoreHorizontal aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-52">
                <DropdownMenuItem asChild>
                  <Link href="/journal?new=1">
                    <BookOpen aria-hidden />
                    {tt["dashboard.quickJournalEntry"]}
                  </Link>
                </DropdownMenuItem>
                <DropdownMenuItem asChild>
                  <Link href="/reports">
                    <BarChart3 aria-hidden />
                    {tt["dashboard.quickViewReports"]}
                  </Link>
                </DropdownMenuItem>
                {!disabledFeatures.includes("aiAssistant") && (
                  <DropdownMenuItem asChild>
                    <Link href="/assistant">
                      <Sparkles aria-hidden />
                      {tt["dashboard.askAssistant"]}
                    </Link>
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
        {!empty && (
          <div className="min-w-0 border-t border-border px-card py-3">
            <PeriodSelector choice={periodChoice} onChange={setPeriodChoice} locale={locale} />
          </div>
        )}
      </div>
      {!empty && (
        <NeedsYouStrip
          companyId={m.selectedCompanyId}
          invoices={m.recentInvoices}
          compliance={m.compliance}
          complianceQuery={m.complianceQuery}
        />
      )}
    </header>
  );
}
