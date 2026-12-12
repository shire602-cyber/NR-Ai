import { useId, useState, type ReactNode } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Money } from "@/components/ui/money";
import { formatDate } from "@/lib/format";
import { cn } from "@/lib/utils";
import { ArrowRight, ChevronDown } from "lucide-react";
import { formatMessage } from "@/lib/i18n";
import { Link } from "wouter";
import {
  BudgetVsActualWidget,
  CashMovement,
  OverdueSummary,
  PeriodComparison,
} from "./PlanningWidgets";
import { ScoreRing, FilingStatusBadge } from "./CompliancePulse";
import { openAuditChecks } from "./auditChecks";
import type { DashboardModel } from "./useCustomerDashboardModel";

const MORE_DETAILS_STORAGE_KEY = "muhasib.dashboard.moreFinancialDetails.open";

function readMoreDetailsOpen(): boolean {
  try {
    return (
      typeof window !== "undefined" && window.localStorage.getItem(MORE_DETAILS_STORAGE_KEY) === "1"
    );
  } catch {
    return false;
  }
}

function writeMoreDetailsOpen(open: boolean): void {
  try {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(MORE_DETAILS_STORAGE_KEY, open ? "1" : "0");
    }
  } catch {
    // Storage blocked: the disclosure state lasts for this visit only.
  }
}

/**
 * Planning (D2b, CTO 4, audit dashboard-01): comparison + budget and cash + overdue
 * sit behind one "More financial details" disclosure, collapsed by default so their
 * layout and queries mount only when opened.
 */
export function DashboardPlanning({ m }: { m: DashboardModel }) {
  const { t, locale, selectedCompanyId, stats, statsLoading } = m;
  const [open, setOpen] = useState(readMoreDetailsOpen);
  const panelId = useId();

  const toggle = () => {
    const next = !open;
    setOpen(next);
    writeMoreDetailsOpen(next);
  };

  return (
    <section
      className="space-y-stack"
      aria-label={t["dashboard.moreFinancialDetails"]}
      data-testid="dashboard-more-financial-details"
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={toggle}
        data-testid="dashboard-more-financial-details-toggle"
        className="flex min-h-11 w-full items-center justify-between gap-4 rounded-xl border border-border bg-card px-card py-3.5 text-start shadow-card-soft transition-colors duration-fast ease-standard hover:border-border-strong hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="min-w-0">
          <span className="block text-h3 font-semibold text-foreground">
            {t["dashboard.moreFinancialDetails"]}
          </span>
          <span className="mt-0.5 block text-caption text-muted-foreground">
            {t["dashboard.moreFinancialDetailsHint"]}
          </span>
        </span>
        <ChevronDown
          className={cn(
            "h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-base ease-standard",
            open && "rotate-180"
          )}
          aria-hidden
        />
      </button>
      {open && (
        <div
          id={panelId}
          className="space-y-stack"
          data-testid="dashboard-more-financial-details-panel"
        >
          <div className="grid grid-cols-1 gap-stack xl:grid-cols-5">
            <div className="xl:col-span-3 xl:has-[+div:empty]:col-span-5">
              <PeriodComparison stats={stats} loading={statsLoading} locale={locale} />
            </div>
            <div className="empty:hidden xl:col-span-2">
              <BudgetVsActualWidget
                companyId={selectedCompanyId}
                asOf={stats?.asOf}
                locale={locale}
                currency={m.company?.baseCurrency ?? undefined}
              />
            </div>
          </div>
          <div className="grid grid-cols-1 gap-stack lg:grid-cols-2">
            <CashMovement stats={stats} loading={statsLoading} locale={locale} />
            <OverdueSummary stats={stats} loading={statsLoading} locale={locale} />
          </div>
        </div>
      )}
    </section>
  );
}

function FilingRow({
  label,
  status,
  nextDue,
  href,
  linkLabel,
  hint,
  m,
}: {
  label: string;
  status: "up_to_date" | "due_soon" | "overdue" | undefined;
  nextDue: string | undefined;
  href: string;
  linkLabel: string;
  hint?: ReactNode;
  m: DashboardModel;
}) {
  const t = m.t as any;
  return (
    <div className="flex items-center justify-between gap-4 py-4">
      <div className="min-w-0">
        <Link
          href={href}
          className="inline-flex min-h-11 items-center text-small font-medium text-foreground hover:underline md:min-h-0"
          title={linkLabel}
        >
          {label}
        </Link>
        <div className="text-caption text-muted-foreground">
          {nextDue
            ? `${t.nextDue ?? t["dashboardPlanning.nextDue"]} ${formatDate(nextDue, m.locale)}`
            : (t.noReturnFiledYet ?? "No return filed yet")}
        </div>
        {hint ? <div className="mt-0.5 text-caption text-muted-foreground">{hint}</div> : null}
      </div>
      <FilingStatusBadge status={status} t={t} />
    </div>
  );
}

/**
 * Filing pulse (compact): audit readiness, VAT 201 and corporate tax as three rows,
 * with the fix-it list one click away instead of always open (CTO 4).
 */
export function CompliancePanel({ m }: { m: DashboardModel }) {
  const { t, compliance, stats } = m;
  if (!compliance) return null;
  const tt = t as any;
  const issues = compliance.auditReadiness?.issues?.length ?? 0;
  const checks = issues > 0 ? openAuditChecks(compliance.auditReadiness) : [];
  const corporateTax = stats?.corporateTax;
  const corporateTaxHint = corporateTax ? (
    <span data-testid="tile-corporate-tax">
      {corporateTax.estimatedLiability == null ? (
        formatMessage(tt["dashboard.ctNeedsAed"], {
          currency: corporateTax.estimateUnavailable?.baseCurrency ?? "",
        })
      ) : (
        <>
          {formatMessage(tt["dashboard.vatHint"], { amount: "" })}
          <Money amount={corporateTax.estimatedLiability} />
        </>
      )}
    </span>
  ) : undefined;
  return (
    <Card className="flex h-full flex-col" data-testid="dashboard-filing-pulse">
      <CardHeader className="flex-row items-center justify-between gap-3 space-y-0 pb-3">
        <CardTitle>{tt.filingPulse ?? t["dashboardPlanning.filingPulse"]}</CardTitle>
        <Link
          href="/compliance-calendar"
          className="inline-flex items-center gap-1 text-small font-medium text-accent hover:underline"
        >
          {t["dashboard.calendarLink"]}
          <ArrowRight className="h-3.5 w-3.5 rtl:-scale-x-100" aria-hidden />
        </Link>
      </CardHeader>
      <CardContent className="flex-1 pt-0">
        <div className="flex items-center gap-5 pb-4">
          <ScoreRing score={compliance.auditReadiness?.score ?? 0} />
          <div className="min-w-0">
            <div className="text-small font-medium text-foreground">
              {tt.auditReadiness ?? t["dashboardPlanning.auditReadiness"]}
            </div>
            <div className="text-caption text-muted-foreground">
              {issues === 0
                ? (tt.auditReadyBooks ?? "No open items — audit-ready books.")
                : `${issues} ${tt.openItemsToResolve ?? "open items to resolve"}`}
            </div>
          </div>
        </div>
        <div className="divide-hairline border-t border-border">
          <FilingRow
            m={m}
            label="VAT 201"
            status={compliance.vatStatus?.filingStatus}
            nextDue={compliance.vatStatus?.nextDue}
            href="/vat-filing"
            linkLabel={tt.openVatWorkspace ?? t["dashboardPlanning.openVatWorkspace"]}
          />
          <FilingRow
            m={m}
            label={tt.corporateTaxLabel ?? t["marketing.demoTabCt"]}
            status={compliance.corporateTaxStatus?.status}
            nextDue={compliance.corporateTaxStatus?.nextDue}
            href="/corporate-tax"
            linkLabel={tt.openTaxWorkpaper ?? t["dashboardPlanning.openTaxWorkpaper"]}
            hint={corporateTaxHint}
          />
        </div>
        {checks.length > 0 && (
          // The open items live in the compliance calendar (spec 3.6), one click away.
          <Link
            href="/compliance-calendar?filter=open"
            className="group flex items-center justify-between gap-3 border-t border-border pt-4 text-small font-medium text-foreground hover:text-accent"
            data-testid="link-raise-score"
          >
            {formatMessage(tt["dashboard.raiseScoreLink"], { count: checks.length })}
            <ArrowRight
              className="nudge-on-hover h-3.5 w-3.5 text-muted-foreground rtl:[scale:-1_1]"
              aria-hidden
            />
          </Link>
        )}
      </CardContent>
    </Card>
  );
}
