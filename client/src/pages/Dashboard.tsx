import { Link } from "wouter";
import { ArrowRight, FileCheck2 } from "lucide-react";
import { formatMessage, useTranslation } from "@/lib/i18n";
import { useEInvoiceReadiness } from "@/components/einvoice/use-einvoice";
import { PageSkeleton } from "@/components/PageSkeleton";
import { ErrorState } from "@/components/ui/error-state";
import { TrialBanner } from "@/components/TrialBanner";
import { useCurrentUser } from "@/hooks/useCurrentUser";
import ClientDashboard from "./ClientDashboard";
import { useCustomerDashboardModel } from "./dashboard/useCustomerDashboardModel";
import { DashboardHero } from "./dashboard/DashboardHero";
import { DashboardOverview } from "./dashboard/DashboardOverview";
import { DashboardPlanning } from "./dashboard/DashboardPlanning";
import { DashboardCharts } from "./dashboard/DashboardCharts";
import { DashboardRecent } from "./dashboard/DashboardRecent";
import { DashboardEmpty } from "./dashboard/DashboardEmpty";
import { isEmptyCompany } from "./dashboard/emptyCompany";
import { GettingStarted } from "./dashboard/GettingStarted";

// Dashboard page shell. State and derived data live in
// dashboard/useCustomerDashboardModel; each visual section is a component under dashboard/.
// Reports live under Reports (spec 3.6): the dashboard no longer carries the report workspace.

export default function Dashboard() {
  const { data: user, isLoading } = useCurrentUser();
  if (isLoading) return <PageSkeleton variant="dashboard" />;
  if (user?.userType === "client") return <ClientDashboard />;
  return <CustomerDashboard />;
}

function CustomerDashboard() {
  const m = useCustomerDashboardModel();
  const empty = isEmptyCompany(m);
  return (
    // Rhythm: one section gap between sections (`--section-gap`), one stack gap inside them.
    // Sections rise in one after another on first render (`stagger-in`, index.css).
    <div className="stagger-in grid min-w-0 grid-cols-[minmax(0,1fr)] gap-y-section">
      <TrialBanner />
      <div className="min-w-0 space-y-3">
        <DashboardHero m={m} empty={empty} />
        {!empty && !(m.statsError && !m.stats) && (
          <EInvoiceAttentionChip companyId={m.selectedCompanyId} />
        )}
      </div>
      {m.statsError && !m.stats ? (
        <ErrorState onRetry={() => void m.refetchStats()} />
      ) : empty ? (
        <DashboardEmpty m={m} />
      ) : (
        <>
          <GettingStarted m={m} />
          <DashboardOverview m={m} />
          <DashboardCharts m={m} />
          <DashboardRecent m={m} />
          <DashboardPlanning m={m} />
        </>
      )}
    </div>
  );
}

function EInvoiceAttentionChip({ companyId }: { companyId: string | null | undefined }) {
  const { t } = useTranslation();
  const query = useEInvoiceReadiness(companyId);
  const data = query.data && query.data.mandate ? query.data : undefined;
  if (!companyId || query.isError || !data) return null;
  // Show only when the e-invoicing mandate applies and setup is incomplete.
  if (data.mandate.scope === "none" || data.total <= 0 || data.done >= data.total) {
    return null;
  }
  const toneDot = data.mandate.mandatory ? "bg-destructive" : "bg-warning";
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Link
        href="/settings/einvoicing"
        className="card-interactive group inline-flex min-h-11 max-w-full items-center gap-2.5 rounded-full border border-border bg-card py-2 pe-4 ps-3.5 text-small font-medium text-foreground shadow-card-soft transition-[border-color,box-shadow,transform] duration-base ease-out hover:border-border-strong hover:shadow-card-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-10 sm:min-h-10 sm:py-0"
        data-testid="needs-you-einvoice-readiness"
      >
        <span aria-hidden className={`h-2 w-2 shrink-0 rounded-full ${toneDot}`} />
        <FileCheck2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0">
          {formatMessage(t["launchProof.readinessNeedsAttentionChip"], {
            done: String(data.done),
            total: String(data.total),
          })}
        </span>
        <ArrowRight
          className="nudge-on-hover h-3.5 w-3.5 shrink-0 text-muted-foreground opacity-60 group-hover:opacity-100 rtl:[scale:-1_1]"
          aria-hidden
        />
      </Link>
    </div>
  );
}
