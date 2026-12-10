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
import { useGettingStartedState } from "./dashboard/gettingStartedState";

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
  const statsFailed = Boolean(m.statsError && !m.stats);
  const gettingStarted = useGettingStartedState(m);
  return (
    // Rhythm: one section gap between sections (`--section-gap`), one stack gap inside them.
    // Sections rise in one after another on first render (`stagger-in`, index.css).
    <div className="stagger-in grid min-w-0 grid-cols-[minmax(0,1fr)] gap-y-section">
      <TrialBanner />
      <div className="min-w-0 space-y-3">
        <DashboardHero
          m={m}
          empty={empty}
          hideEinvoiceChip={!statsFailed && gettingStarted.einvoiceChipHidden}
        />
      </div>
      {statsFailed ? (
        <ErrorState onRetry={() => void m.refetchStats()} />
      ) : empty ? (
        <DashboardEmpty m={m} gettingStarted={gettingStarted} />
      ) : (
        <>
          <GettingStarted m={m} state={gettingStarted} />
          <DashboardOverview m={m} />
          <DashboardCharts m={m} />
          <DashboardRecent m={m} />
          <DashboardPlanning m={m} />
        </>
      )}
    </div>
  );
}
