import { bareMarketingRedirect, siteLocale } from "@/components/marketing/phase/routes";
// zod 3-compatible validation messages for forms (R17-27). Installed by the app root
// (and by the public pages' providers) rather than main.tsx, so the landing page does
// not download zod before its first paint (D1b).
import { landingPathFor, onboardingRedirectTarget } from "@/lib/app-landing";
import "@shared/zod-config";
import { useCallback, useContext, useEffect, Suspense } from "react";
import { lazyWithReload, clearChunkReloadGuards } from "@/lib/lazyWithReload";
import { Switch, Route, Redirect, useLocation, Link } from "wouter";
import { BANK_STATEMENT_ENTRY, isRetiredBankReturnPath } from "@shared/bank-statement-routes";
import { queryClient } from "./lib/queryClient";
import { QueryClientProvider, useIsFetching } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { PeriodLockReasonDialog } from "@/components/PeriodLockReasonDialog";
import { MfaStepUpDialog } from "@/components/MfaStepUpDialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar";
import { AppSidebar } from "@/components/layout/AppSidebar";
import { PortalLayout } from "@/components/layout/PortalLayout";
import { ProtectedRoute } from "@/components/layout/ProtectedRoute";
import { isAppSectionPath } from "@/components/layout/app-sections";
import { ErrorBoundary, SectionBoundary } from "@/components/ErrorBoundary";
import { formatMessage, useI18n, useTranslation } from "@/lib/i18n";
import { useCurrentUser } from "@/hooks/useCurrentUser";
import { useRouteAnnouncer } from "@/hooks/useRouteAnnouncer";
import { useFirmAccess } from "@/components/FirmRouteAccess";
import { Button } from "@/components/ui/button";
import { Building2, ArrowLeft, Search } from "lucide-react";
import { AccountMenu } from "@/components/layout/AccountMenu";
import { Loader2 } from "lucide-react";
import { PageSkeleton } from "@/components/PageSkeleton";

// All pages lazy-loaded for route-level code splitting.
// Layout shell (AppSidebar, ProtectedLayout) is NOT lazy — needed immediately.
const NotFound = lazyWithReload(() => import("@/pages/not-found"));
const PublicNotFound = lazyWithReload(() => import("@/pages/PublicNotFound"));
// WP-A: design-system gallery for review screenshots. Not a production route: it only exists
// in builds made with VITE_UI_GALLERY=1 (the constant folds to null otherwise, the chunk is
// never emitted and the path below is never registered).
const UiGallery =
  import.meta.env.VITE_UI_GALLERY === "1" ? lazyWithReload(() => import("@/dev/UiGallery")) : null;
const UI_GALLERY_PATH = "/__ui";
const Login = lazyWithReload(() => import("@/pages/Login"));
const Register = lazyWithReload(() => import("@/pages/Register"));
const AuthCallback = lazyWithReload(() => import("@/pages/AuthCallback"));
const ForgotPassword = lazyWithReload(() => import("@/pages/ForgotPassword"));
const ResetPassword = lazyWithReload(() => import("@/pages/ResetPassword"));
const Dashboard = lazyWithReload(() => import("@/pages/Dashboard"));
const PhaseSite = lazyWithReload(() => import("@/components/marketing/phase/PhaseSite"));
const Services = lazyWithReload(() => import("@/pages/Services"));
const PublicInvoiceView = lazyWithReload(() => import("@/pages/PublicInvoiceView"));
const EInvoicingApprove = lazyWithReload(() => import("@/pages/EInvoicingApprove"));
const CustomerPortal = lazyWithReload(() => import("@/pages/CustomerPortal"));
const PrivacyPolicy = lazyWithReload(() => import("@/pages/PrivacyPolicy"));
const TermsOfService = lazyWithReload(() => import("@/pages/TermsOfService"));
const CookiePolicy = lazyWithReload(() => import("@/pages/CookiePolicy"));
const TrustSecurity = lazyWithReload(() => import("@/pages/TrustSecurity"));
const HelpCenter = lazyWithReload(() => import("@/pages/HelpCenter"));
const MigrationGuides = lazyWithReload(() => import("@/pages/MigrationGuides"));
const DemoWorkspace = lazyWithReload(() => import("@/pages/DemoWorkspace"));

// Client Portal — lazy loaded
const PortalDashboard = lazyWithReload(() => import("@/pages/portal/PortalDashboard"));
const PortalInvoices = lazyWithReload(() => import("@/pages/portal/PortalInvoices"));
const PortalDocuments = lazyWithReload(() => import("@/pages/portal/PortalDocuments"));
const PortalStatements = lazyWithReload(() => import("@/pages/portal/PortalStatements"));
const PortalMessages = lazyWithReload(() => import("@/pages/portal/PortalMessages"));
const PortalAccount = lazyWithReload(() => import("@/pages/portal/PortalAccount"));
// STEP5: public invitation page (the customer sets a password).
const PortalJoin = lazyWithReload(() => import("@/pages/portal/PortalJoin"));

// Firm (NRA Management Center) — lazy loaded
const ClientPortfolio = lazyWithReload(() => import("@/pages/firm/ClientPortfolio"));
const ClientProfile = lazyWithReload(() => import("@/pages/firm/ClientProfile"));
const StaffManagement = lazyWithReload(() => import("@/pages/firm/StaffManagement"));
const BulkOperations = lazyWithReload(() => import("@/pages/firm/BulkOperations"));
const FirmHealth = lazyWithReload(() => import("@/pages/firm/FirmHealth"));
const FirmComms = lazyWithReload(() => import("@/pages/firm/FirmComms"));
const EmailIntake = lazyWithReload(() => import("@/pages/firm/EmailIntake"));
const FirmAnalytics = lazyWithReload(() => import("@/pages/firm/FirmAnalytics"));
const LeadPipeline = lazyWithReload(() => import("@/pages/firm/LeadPipeline"));
const ValueOps = lazyWithReload(() => import("@/pages/firm/ValueOps"));
const PracticeWorkspace = lazyWithReload(() => import("@/pages/firm/PracticeWorkspace"));
const EInvoicingAppointments = lazyWithReload(() => import("@/pages/firm/EInvoicingAppointments"));
const FirmCommandCenter = lazyWithReload(() => import("@/pages/FirmCommandCenter"));

// Core accounting
const ChartOfAccounts = lazyWithReload(() => import("@/pages/ChartOfAccounts"));
const AccountLedger = lazyWithReload(() => import("@/pages/AccountLedger"));
const Invoices = lazyWithReload(() => import("@/pages/Invoices"));
const Journal = lazyWithReload(() => import("@/pages/Journal"));
const JournalEntryDetail = lazyWithReload(() => import("@/pages/JournalEntryDetail"));
const Reports = lazyWithReload(() => import("@/pages/Reports"));
const PartyStatements = lazyWithReload(() => import("@/pages/reports/PartyStatements"));
const FirmRelationship = lazyWithReload(() => import("@/pages/portal/FirmRelationship"));
const Receipts = lazyWithReload(() => import("@/pages/Receipts"));
const CompanySettings = lazyWithReload(() => import("@/pages/CompanySettings"));
const SecuritySettings = lazyWithReload(() => import("@/pages/SecuritySettings"));
const ApprovalsSettings = lazyWithReload(() => import("@/pages/settings/Approvals"));
const NumberingSettings = lazyWithReload(() => import("@/pages/settings/Numbering"));
const EInvoicingSettings = lazyWithReload(() => import("@/pages/EInvoicingSettings"));
const TaxRates = lazyWithReload(() => import("@/pages/settings/TaxRates"));

// Lazy-loaded pages (large or infrequently visited)
const Admin = lazyWithReload(() => import("@/pages/Admin"));
const ClientImport = lazyWithReload(() => import("@/pages/ClientImport"));
const AIHub = lazyWithReload(() => import("@/pages/AIHub"));
const AnalyticsHub = lazyWithReload(() => import("@/pages/AnalyticsHub"));
const UserInvitations = lazyWithReload(() => import("@/pages/UserInvitations"));
const ActivityLogs = lazyWithReload(() => import("@/pages/ActivityLogs"));
const AdminDocuments = lazyWithReload(() => import("@/pages/AdminDocuments"));
const AdminPricing = lazyWithReload(() => import("@/pages/AdminPricing"));
const GrowthProspects = lazyWithReload(() => import("@/pages/admin/GrowthProspects"));

const Payroll = lazyWithReload(() => import("@/pages/Payroll"));
const FixedAssets = lazyWithReload(() => import("@/pages/FixedAssets"));
const Budgets = lazyWithReload(() => import("@/pages/Budgets"));
const DocumentVault = lazyWithReload(() => import("@/pages/DocumentVault"));
const BillPay = lazyWithReload(() => import("@/pages/BillPay"));
const Vendors = lazyWithReload(() => import("@/pages/Vendors"));
const DebitNotes = lazyWithReload(() => import("@/pages/DebitNotes"));
const ExpenseClaims = lazyWithReload(() => import("@/pages/ExpenseClaims"));
const Inventory = lazyWithReload(() => import("@/pages/Inventory"));
const Quotes = lazyWithReload(() => import("@/pages/Quotes"));
const CreditNotes = lazyWithReload(() => import("@/pages/CreditNotes"));
const PurchaseOrders = lazyWithReload(() => import("@/pages/PurchaseOrders"));
const CostCenters = lazyWithReload(() => import("@/pages/CostCenters"));
const FinancialStatements = lazyWithReload(() => import("@/pages/FinancialStatements"));
const InvoiceTemplates = lazyWithReload(() => import("@/pages/InvoiceTemplates"));
const DocumentVersions = lazyWithReload(() => import("@/pages/DocumentVersions"));
const DeveloperSettings = lazyWithReload(() => import("@/pages/DeveloperSettings"));
const NotificationPreferences = lazyWithReload(() => import("@/pages/NotificationPreferences"));
const Subscription = lazyWithReload(() => import("@/pages/Subscription"));
const ExchangeRates = lazyWithReload(() => import("@/pages/ExchangeRates"));
const CompanyGroups = lazyWithReload(() => import("@/pages/CompanyGroups"));
const Consolidation = lazyWithReload(() => import("@/pages/Consolidation"));
const RecurringInvoices = lazyWithReload(() => import("@/pages/RecurringInvoices"));
// WQ1: one receipt over several invoices, and a sale paid on the spot.
const ReceivePayment = lazyWithReload(() => import("@/pages/sales/ReceivePayment"));
const CashSale = lazyWithReload(() => import("@/pages/sales/CashSale"));
const PaymentChasing = lazyWithReload(() => import("@/pages/PaymentChasing"));

const CustomerContacts = lazyWithReload(() => import("@/pages/CustomerContacts"));
const IntegrationsHub = lazyWithReload(() => import("@/pages/IntegrationsHub"));
const Notifications = lazyWithReload(() => import("@/pages/Notifications"));
const DocumentChasing = lazyWithReload(() => import("@/pages/DocumentChasing"));
const Feedback = lazyWithReload(() => import("@/pages/Feedback"));

const Onboarding = lazyWithReload(() => import("@/pages/Onboarding"));
const BankReconciliation = lazyWithReload(() => import("@/pages/BankReconciliation"));
const BankAccounts = lazyWithReload(() => import("@/pages/BankAccounts"));
const EvidenceCenter = lazyWithReload(() => import("@/pages/EvidenceCenter"));
const VATFiling = lazyWithReload(() => import("@/pages/VATFiling"));
const VatBadDebtRelief = lazyWithReload(() => import("@/pages/VatBadDebtRelief"));
const VATAutopilot = lazyWithReload(() => import("@/pages/VATAutopilot"));
const CorporateTax = lazyWithReload(() => import("@/pages/CorporateTax"));
const TeamManagement = lazyWithReload(() => import("@/pages/TeamManagement"));
const TaxReturnArchive = lazyWithReload(() => import("@/pages/TaxReturnArchive"));
const ComplianceCalendar = lazyWithReload(() => import("@/pages/ComplianceCalendar"));
const TaskCenter = lazyWithReload(() => import("@/pages/TaskCenter"));
const History = lazyWithReload(() => import("@/pages/History"));
const BackupRestore = lazyWithReload(() => import("@/pages/BackupRestore"));
const ImportWizard = lazyWithReload(() => import("@/pages/ImportWizard"));
const CashFlowForecast = lazyWithReload(() => import("@/pages/CashFlowForecast"));
const AnomalyDetection = lazyWithReload(() => import("@/pages/AnomalyDetection"));
const MonthEndClose = lazyWithReload(() => import("@/pages/MonthEndClose"));

function PageLoader({
  variant,
}: { variant?: "list" | "detail" | "dashboard" | "form" | "minimal" } = {}) {
  return <PageSkeleton variant={variant ?? "list"} />;
}

export function MinimalPageLoader() {
  const { t } = useTranslation();
  return (
    <div role="status" className="flex items-center justify-center h-64" aria-busy="true">
      <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" aria-hidden="true" />
      <span className="sr-only">{t["shell.pageLoading"]}</span>
    </div>
  );
}

function routeName(location: string): string {
  const seg = location.split("/").filter(Boolean)[0] ?? "app";
  return seg
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function pathnameOnly(location: string): string {
  return location.split(/[?#]/)[0] || "/";
}

function loginRedirectForCurrentPath(): string {
  const next = `${window.location.pathname}${window.location.search}`;
  if (
    !next.startsWith("/") ||
    next.startsWith("//") ||
    next.startsWith("/\\") ||
    next === "/login"
  ) {
    return "/login";
  }
  return `/login?next=${encodeURIComponent(next)}`;
}

import { DeferredInstallPrompt } from "@/components/DeferredInstallPrompt";
import { MobileNav } from "@/components/MobileNav";
import { NotificationBell } from "@/components/NotificationBell";
import { OfflineIndicator } from "@/components/OfflineIndicator";
import { RouteGuard } from "@/components/layout/RouteGuard";
import { PilotRouteGate } from "@/components/layout/PilotRouteGate";
import { useDefaultCompany } from "@/hooks/useDefaultCompany";
import { ActiveCompanyProvider, useActiveCompany } from "@/components/ActiveCompanyProvider";
import { RTLProvider } from "@/components/RTLProvider";
import "@/styles/rtl.css";
import "@/styles/mobile.css";

// Components
import { canRunCompanyOnboarding } from "@/lib/companyRole";
import { PlanLimitDialog } from "@/components/billing/PlanLimitDialog";
import { PlanLockBanner } from "@/components/billing/PlanLockBanner";
import { usePlanLockFeature } from "@/hooks/usePlanLockFeature";
import { ReadOnlyForms } from "@/components/billing/ReadOnlyForms";
import { TrialAccessGate } from "@/components/billing/TrialAccessGate";
import { TrialBanner, TRIAL_WARN_DAYS } from "@/components/TrialBanner";
import { TrialReadOnlyContext, TrialStatusManagedContext } from "@/lib/trial-access";
import { useSubscription } from "@/hooks/useSubscription";
import { CommandPaletteProvider } from "@/components/CommandPaletteProvider";
import { GlobalShortcutsProvider } from "@/components/ShortcutsHelp";
import { SkipLink } from "@/components/SkipLink";
import { RedirectTo } from "@/components/layout/RedirectTo";
import { openCommandPalette } from "@/lib/commandPalette";
import { ThemeToggle } from "@/components/ui/theme-toggle";
import { MotionToggle } from "@/components/ui/motion-toggle";
import { AppSurface } from "@/components/layout/AppSurface";
import { BrandMark } from "@/components/BrandMark";
import { CompanySwitcher } from "@/components/CompanySwitcher";

function FirmContextBanner() {
  const { company, isFirmContext, clearActiveClientCompany } = useActiveCompany();
  const [, navigate] = useLocation();
  const { t } = useTranslation();

  if (!isFirmContext || !company) return null;

  const goBackToFirm = () => {
    clearActiveClientCompany();
    navigate("/firm/clients");
  };

  return (
    <div
      role="region"
      aria-label={t["shell.managing"]}
      className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-brand-50 px-3 py-2 dark:bg-brand-950/60 md:px-6"
      data-testid="firm-context-banner"
    >
      <div className="flex items-center gap-2 min-w-0">
        <Building2 className="w-4 h-4 text-primary shrink-0" />
        <span className="eyebrow shrink-0 text-accent">{t["shell.managing"]}</span>
        <span className="font-semibold text-sm truncate" data-testid="firm-context-company-name">
          {company.name}
        </span>
        {company.trnVatNumber && (
          <span className="text-xs text-muted-foreground hidden sm:inline">
            · {formatMessage(t["shell.trn"], { trn: company.trnVatNumber })}
          </span>
        )}
      </div>
      <Button size="sm" variant="outline" onClick={goBackToFirm} data-testid="button-back-to-firm">
        <ArrowLeft className="w-3.5 h-3.5 me-1.5 rtl:rotate-180" />
        {t["shell.backToFirm"]}
      </Button>
    </div>
  );
}

/**
 * Single status slot in ProtectedLayout: renders at most one banner by priority so shell bars
 * never stack above page content:
 *   1. Firm context
 *   2. Trial expired or locked
 *   3. Plan lock
 *   4. Trial (at TRIAL_WARN_DAYS or less; above that the sidebar footer shows a one-line pill)
 */
function ShellStatusSlot({ trialNotice }: { trialNotice: React.ReactNode }) {
  const { company, isFirmContext } = useActiveCompany();
  const readOnly = useContext(TrialReadOnlyContext);
  const { trial } = useSubscription();
  const lockedFeature = usePlanLockFeature();

  let banner: React.ReactNode = null;
  let kind: "firm-context" | "trial-locked" | "trial-expired" | "plan-lock" | "trial" | null = null;

  if (isFirmContext && company) {
    banner = <FirmContextBanner />;
    kind = "firm-context";
  } else if (trialNotice) {
    banner = trialNotice;
    kind = "trial-locked";
  } else if (!readOnly && trial?.ended) {
    banner = (
      <div className="px-3 pt-3 md:px-6">
        <TrialBanner />
      </div>
    );
    kind = "trial-expired";
  } else if (lockedFeature) {
    banner = <PlanLockBanner />;
    kind = "plan-lock";
  } else if (!readOnly && trial && trial.daysLeft <= TRIAL_WARN_DAYS) {
    banner = (
      <div className="px-3 pt-3 md:px-6">
        <TrialBanner />
      </div>
    );
    kind = "trial";
  }

  if (!banner) return null;

  return (
    <div className="shrink-0" data-testid="shell-status-slot" data-status-banner={kind}>
      {banner}
    </div>
  );
}

function WorkspaceLayout({ children }: { children: React.ReactNode }) {
  return (
    <TrialAccessGate
      billing={
        <Suspense fallback={<PageLoader variant="form" />}>
          <Subscription />
        </Suspense>
      }
    >
      {(trialNotice) => <ProtectedLayout trialNotice={trialNotice}>{children}</ProtectedLayout>}
    </TrialAccessGate>
  );
}

function ProtectedLayout({
  children,
  trialNotice,
}: {
  children: React.ReactNode;
  trialNotice: React.ReactNode;
}) {
  const [location, navigate] = useLocation();
  const { t } = useTranslation();
  const { company, hasNoCompanies, isLoading: companyLoading } = useDefaultCompany();
  const { isFirmContext, isSwitchingClient } = useActiveCompany();
  const companiesFetching = useIsFetching({ queryKey: ["/api/companies"] });
  const pathname = pathnameOnly(location);
  const isFirmRoute = pathname === "/firm" || pathname.startsWith("/firm/");
  // Discard client-specific page state (including unsaved forms) on a company switch.
  const pageKey = isFirmRoute ? location : JSON.stringify([location, company?.id]);
  // Title and focus follow each in-app navigation (WCAG 2.4.2, 2.4.3).
  useRouteAnnouncer(pageKey);

  useEffect(() => {
    // R18-08: the redirect is deterministic per-user state, not a per-session flag. While the
    // company has not finished onboarding the user is sent to /onboarding; every exit from the
    // wizard marks the company complete server-side, so there is no loop. The wizard, the NR
    // console, a client workspace a firm staffer is operating in (or is just switching into:
    // "Open books") and in-flight company refetches never redirect. Only the owner runs the
    // wizard; invited members use the app while the owner finishes (J4).
    if (trialNotice) return;
    const target = onboardingRedirectTarget({
      pathname,
      companyLoading,
      isFirmContext,
      switchingClient: isSwitchingClient,
      companiesFetching: companiesFetching > 0,
      hasNoCompanies,
      company,
      canRunOnboarding: canRunCompanyOnboarding(company),
    });
    if (target) navigate(target);
  }, [
    company,
    hasNoCompanies,
    companyLoading,
    companiesFetching,
    pathname,
    trialNotice,
    navigate,
    isFirmContext,
    isSwitchingClient,
  ]);

  const style = {
    "--sidebar-width": "17.5rem",
    "--sidebar-width-icon": "3rem",
  };

  return (
    <SidebarProvider style={style as React.CSSProperties}>
      <SkipLink />
      <AppSurface />
      <div className="app-canvas flex h-screen w-full min-w-0 bg-background supports-[height:100dvh]:h-dvh">
        <AppSidebar />
        <div className="flex flex-col flex-1 min-w-0">
          <header role="banner" className="surface-glass sticky top-0 z-20 shrink-0">
            <div className="mx-auto flex min-h-header w-full max-w-[var(--content-max)] items-center justify-between gap-1 px-[var(--page-gutter)] sm:gap-4">
              <div className="flex min-w-0 flex-1 items-center gap-2">
                {/* Desktop: sidebar toggle. Mobile (CTO 8): brand mark + company name button
                    that opens the company switcher; navigation lives in the bottom bar. */}
                <SidebarTrigger
                  data-testid="button-sidebar-toggle"
                  aria-label={t["shell.toggleSidebar"]}
                  className="hidden text-muted-foreground hover:text-foreground md:inline-flex"
                />
                <button
                  type="button"
                  onClick={openCommandPalette}
                  data-testid="button-command-palette"
                  title={t["shell.searchAndCommands"]}
                  aria-keyshortcuts="Control+K Meta+K"
                  className="topbar-search ms-2 hidden h-10 min-w-0 w-40 items-center gap-2.5 rounded-lg border border-input bg-card/80 ps-4 pe-2.5 text-muted-foreground shadow-[var(--control-shadow)] transition-[border-color,color,box-shadow,width] duration-base ease-out hover:border-border-strong hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:flex lg:w-64"
                >
                  <Search className="h-4 w-4 shrink-0" aria-hidden />
                  <span className="flex-1 text-start text-small">{t["shell.search"]}</span>
                  <kbd aria-hidden="true" className="kbd">
                    ⌘K
                  </kbd>
                </button>
                <Link
                  href="/dashboard"
                  aria-label={t.dashboard}
                  className="shrink-0 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:hidden"
                >
                  <BrandMark size="sm" />
                </Link>
                <div className="min-w-0 flex-1 md:hidden">
                  <CompanySwitcher variant="compact" />
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-0.5 md:gap-2">
                <button
                  type="button"
                  onClick={openCommandPalette}
                  aria-label={t["shell.searchAndCommands"]}
                  className="flex h-9 w-9 items-center justify-center rounded-md text-muted-foreground transition-colors duration-fast hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:hidden"
                >
                  <Search className="h-4 w-4" aria-hidden />
                </button>
                <OfflineIndicator />
                {/* On mobile the theme choice lives in the More sheet (CTO 8). */}
                {/* Visible pause / play for decorative motion (also in the account menu). */}
                <MotionToggle className="hidden md:inline-flex" />
                <ThemeToggle className="hidden md:inline-flex" />
                <NotificationBell />
                {/* R3 (CTO 23): avatar menu with a persistent Help / talk-to-an-accountant entry. */}
                <AccountMenu />
              </div>
            </div>
          </header>
          <ShellStatusSlot trialNotice={trialNotice} />
          <ReadOnlyForms />
          <main
            id="main-content"
            tabIndex={-1}
            className="min-h-0 min-w-0 flex-1 overflow-auto focus:outline-none"
          >
            <TrialStatusManagedContext.Provider value>
              <div className="page-container">
                <RouteGuard>
                  {/* Content fades in + 4 px once per route change: CSS only (`page-enter`, which
                      reduced-motion neutralises), so the shell does not ship framer-motion. */}
                  <div key={pageKey} className="page-enter">
                    <SectionBoundary name={routeName(location)}>{children}</SectionBoundary>
                  </div>
                </RouteGuard>
              </div>
            </TrialStatusManagedContext.Provider>
          </main>
        </div>
      </div>
      <MobileNav />
      <PlanLimitDialog />
      <CommandPaletteProvider />
      <GlobalShortcutsProvider />
    </SidebarProvider>
  );
}

// Guard: client portal routes require userType 'client_portal' or 'client'
function AccessRedirect({
  title,
  description,
  redirectTo,
  actionLabel,
}: {
  title: string;
  description: string;
  redirectTo: string;
  actionLabel?: string;
}) {
  const [, navigate] = useLocation();
  const { t } = useTranslation();
  const redirect = useCallback(() => {
    navigate(redirectTo);
    if (redirectTo.startsWith("/login")) {
      window.location.replace(redirectTo);
    }
  }, [navigate, redirectTo]);

  useEffect(() => {
    redirect();
  }, [redirect]);

  return (
    <div className="min-h-[50vh] flex items-center justify-center p-6">
      <div className="max-w-md text-center space-y-3">
        <h1 className="text-xl font-semibold">{title}</h1>
        <p className="text-sm text-muted-foreground">{description}</p>
        <Button variant="outline" onClick={redirect}>
          {actionLabel ?? t["shell.goToDashboard"]}
        </Button>
      </div>
    </div>
  );
}

function PortalRoute({ children }: { children: React.ReactNode }) {
  const { data: user, isLoading } = useCurrentUser();
  const { t } = useTranslation();

  if (isLoading) return null;
  if (!user)
    return (
      <AccessRedirect
        title={t["shell.signInRequiredTitle"]}
        description={t["shell.signInPortalDescription"]}
        redirectTo={loginRedirectForCurrentPath()}
        actionLabel={t["shell.signIn"]}
      />
    );
  // A portal login, or any account that accepted a supplier's invitation (STEP5, G8).
  if (user.userType !== "client_portal" && !(Number(user.portalAccounts) > 0)) {
    return (
      <AccessRedirect
        title={t["shell.portalAccessTitle"]}
        description={t["shell.portalAccessDescription"]}
        redirectTo="/dashboard"
      />
    );
  }
  return <>{children}</>;
}

// Guard: every /firm/* page is NR-internal (platform admins and NR staff only).
// Logic lives in components/FirmRouteAccess.ts; the server enforces the same
// rule on /api/firm/*.
function FirmRoute({ children }: { children: React.ReactNode }) {
  const { data: user, isLoading } = useCurrentUser();
  const access = useFirmAccess(user);
  const { t } = useTranslation();

  if (isLoading || access.isLoading) return null;
  if (!user)
    return (
      <AccessRedirect
        title={t["shell.signInRequiredTitle"]}
        description={t["shell.signInFirmDescription"]}
        redirectTo={loginRedirectForCurrentPath()}
        actionLabel={t["shell.signIn"]}
      />
    );
  if (!access.canAccessFirm) {
    return (
      <AccessRedirect
        title={t["shell.firmAccessTitle"]}
        description={t["shell.firmAccessDescription"]}
        redirectTo="/dashboard"
      />
    );
  }
  return <>{children}</>;
}

function Router() {
  const [location, setLocation] = useLocation();
  const { data: user, isLoading: userLoading } = useCurrentUser();
  const pathname = pathnameOnly(location);

  // Redirect authenticated users from landing to their home (portal or main dashboard)
  useEffect(() => {
    if (pathname === "/" && user) {
      setLocation(landingPathFor(user));
    }
  }, [pathname, user, setLocation]);

  if (isRetiredBankReturnPath(pathname)) return <Redirect to={BANK_STATEMENT_ENTRY} replace />;

  // Bare /pricing, /e-invoicing ... show the language-prefixed marketing page.
  const bareTarget = bareMarketingRedirect(pathname);
  if (bareTarget) return <Redirect to={bareTarget} replace />;

  // Guard: authenticated users at root - wait for redirect
  if (pathname === "/" && userLoading) {
    return null;
  }

  if (pathname === "/" && user) {
    return null;
  }

  // Landing page (public only).
  // `initial={false}` skips the entry fade so the page is visible immediately;
  // a stalled or throttled animation must never leave the root at opacity:0.
  if ((pathname === "/" && !user) || siteLocale(pathname)) {
    return (
      <div key="landing">
        <Suspense fallback={<MinimalPageLoader />}>
          <PhaseSite />
        </Suspense>
      </div>
    );
  }

  // Client Portal routes — authenticated, portal layout
  if (pathname === "/client-portal" || pathname === "/client-portal/") {
    return <RedirectTo to="/client-portal/dashboard" />;
  }

  if (pathname.startsWith("/client-portal/")) {
    return (
      <PortalRoute>
        <PortalLayout>
          <PilotRouteGate>
            <Suspense fallback={<PageLoader variant="dashboard" />}>
              <Switch>
                <Route path="/client-portal/dashboard" component={PortalDashboard} />
                <Route path="/client-portal/invoices" component={PortalInvoices} />
                <Route path="/client-portal/documents" component={PortalDocuments} />
                <Route path="/client-portal/statements" component={PortalStatements} />
                <Route path="/client-portal/messages" component={PortalMessages} />
                <Route path="/client-portal/account" component={PortalAccount} />
                <Route component={NotFound} />
              </Switch>
            </Suspense>
          </PilotRouteGate>
        </PortalLayout>
      </PortalRoute>
    );
  }

  // Full-page protected route: onboarding wizard (no sidebar)
  if (pathname === "/onboarding") {
    return (
      <ProtectedRoute>
        <TrialAccessGate>
          {(trialNotice) =>
            trialNotice ? (
              <RedirectTo to="/dashboard" />
            ) : (
              <Suspense fallback={<PageLoader variant="form" />}>
                <Onboarding />
              </Suspense>
            )
          }
        </TrialAccessGate>
      </ProtectedRoute>
    );
  }

  // Public routes (no sidebar)
  if (
    pathname === "/login" ||
    pathname === "/register" ||
    pathname === "/auth/callback" ||
    pathname === "/forgot-password" ||
    pathname === "/reset-password" ||
    pathname === "/verify-email" ||
    pathname === "/services" ||
    pathname === "/trust" ||
    pathname === "/help" ||
    pathname === "/migration-guides" ||
    pathname === "/demo" ||
    pathname === "/privacy" ||
    pathname === "/terms" ||
    pathname === "/cookies" ||
    pathname.startsWith("/view/invoice/") ||
    pathname.startsWith("/portal/")
  ) {
    return (
      <div key={location}>
        <Suspense fallback={<MinimalPageLoader />}>
          <Switch>
            <Route path="/login" component={Login} />
            <Route path="/register" component={Register} />
            <Route path="/auth/callback" component={AuthCallback} />
            <Route path="/forgot-password" component={ForgotPassword} />
            <Route path="/reset-password" component={ResetPassword} />
            <Route path="/verify-email" component={Login} />
            <Route path="/services" component={Services} />
            <Route path="/view/invoice/:token" component={PublicInvoiceView} />
            {/* WQ5: no-login e-invoicing approver page (before /portal/:token). */}
            <Route path="/portal/einvoicing-approve/:token" component={EInvoicingApprove} />
            <Route path="/portal/join" component={PortalJoin} />
            <Route path="/portal/:token" component={CustomerPortal} />
            <Route path="/trust" component={TrustSecurity} />
            <Route path="/help" component={HelpCenter} />
            <Route path="/migration-guides" component={MigrationGuides} />
            <Route path="/demo" component={DemoWorkspace} />
            <Route path="/privacy" component={PrivacyPolicy} />
            <Route path="/terms" component={TermsOfService} />
            <Route path="/cookies" component={CookiePolicy} />
          </Switch>
        </Suspense>
      </div>
    );
  }

  // Signed out on a path that is not part of the app: the public 404, not the sign-in screen
  // (spec 3.1). Known app sections still send the visitor to sign in with the deep link kept.
  if (!userLoading && !user && !isAppSectionPath(pathname)) {
    return (
      <Suspense fallback={<MinimalPageLoader />}>
        <PublicNotFound />
      </Suspense>
    );
  }

  // Protected routes (with sidebar)
  return (
    <ProtectedRoute>
      <WorkspaceLayout>
        <Suspense fallback={<PageLoader variant="list" />}>
          <Switch>
            <Route path="/dashboard" component={Dashboard} />
            {/* Company profile and company settings are one page (/settings/company). */}
            <Route path="/company-profile">
              <RedirectTo to="/settings/company" />
            </Route>
            <Route path="/firm-relationship" component={FirmRelationship} />
            <Route path="/settings/company" component={CompanySettings} />
            <Route path="/settings/security" component={SecuritySettings} />
            <Route path="/settings/approvals" component={ApprovalsSettings} />
            <Route path="/settings/numbering" component={NumberingSettings} />
            <Route path="/settings/einvoicing" component={EInvoicingSettings} />
            <Route path="/settings/tax-rates" component={TaxRates} />
            {/* Consolidated routes (R18-09, R20-08, R15-09): legacy URLs redirect */}
            <Route path="/accounts">
              <RedirectTo to="/chart-of-accounts" />
            </Route>
            <Route path="/chart-of-accounts" component={ChartOfAccounts} />
            <Route path="/accounts/:id/ledger" component={AccountLedger} />
            {/* Spec 3.7: the invoice editor is a full page inside the shell. */}
            <Route path="/invoices/new" component={Invoices} />
            <Route path="/invoices/:id/edit" component={Invoices} />
            {/* SWEEP: notification links stored before the fix pointed at /invoices/<id>. */}
            <Route path="/invoices/:id">
              {(params) => <RedirectTo to={`/invoices?open=${params.id}`} />}
            </Route>
            <Route path="/invoices" component={Invoices} />
            <Route path="/sales/receive-payment" component={ReceivePayment} />
            <Route path="/sales/cash-sale" component={CashSale} />
            <Route path="/banking">
              <Redirect to={BANK_STATEMENT_ENTRY} replace />
            </Route>
            <Route path="/compliance">
              <RedirectTo to="/compliance-calendar" />
            </Route>
            <Route path="/settings">
              <RedirectTo to="/settings/company" />
            </Route>
            <Route path="/recurring-invoices/new" component={RecurringInvoices} />
            <Route path="/recurring-invoices/:id/edit" component={RecurringInvoices} />
            <Route path="/recurring-invoices" component={RecurringInvoices} />
            <Route path="/payment-chasing" component={PaymentChasing} />
            {/* STEP1 F3: the AI-drafts notice stored /journal-entries?status=draft (no such page). */}
            <Route path="/journal-entries">
              <RedirectTo to="/journal" />
            </Route>
            <Route path="/journal" component={Journal} />
            <Route path="/journal/:id" component={JournalEntryDetail} />
            <Route path="/reports" component={Reports} />
            <Route path="/reports/statements-of-account" component={PartyStatements} />
            <Route path="/receipts" component={Receipts} />
            {/* Spec 3.8: receipt automation is a tab of Receipts. */}
            <Route path="/receipt-autopilot">
              <RedirectTo to="/receipts?tab=automation" />
            </Route>
            <Route path="/contacts" component={CustomerContacts} />
            <Route path="/inventory" component={Inventory} />
            <Route path="/quotes/new" component={Quotes} />
            <Route path="/quotes/:id/edit" component={Quotes} />
            <Route path="/quotes" component={Quotes} />
            {/* A credit note is created against an invoice and replaced, never edited. */}
            <Route path="/credit-notes/new" component={CreditNotes} />
            <Route path="/credit-notes" component={CreditNotes} />
            <Route path="/purchase-orders/new" component={PurchaseOrders} />
            <Route path="/purchase-orders/:id/edit" component={PurchaseOrders} />
            <Route path="/purchase-orders" component={PurchaseOrders} />
            <Route path="/cost-centers" component={CostCenters} />
            <Route path="/financial-statements" component={FinancialStatements} />
            {/* Spec 3.9: rules and suggested matches are tabs of Bank reconciliation. */}
            <Route path="/reconciliation-rules">
              <RedirectTo to="/bank-reconciliation?tab=rules" />
            </Route>
            <Route path="/invoice-templates" component={InvoiceTemplates} />
            <Route path="/document-versions" component={DocumentVersions} />
            <Route path="/developer-settings" component={DeveloperSettings} />
            <Route path="/notification-preferences" component={NotificationPreferences} />
            <Route path="/subscription" component={Subscription} />
            <Route path="/exchange-rates" component={ExchangeRates} />
            <Route path="/company-groups" component={CompanyGroups} />
            <Route path="/consolidation" component={Consolidation} />
            <Route path="/payroll" component={Payroll} />
            <Route path="/bill-pay/new" component={BillPay} />
            <Route path="/bill-pay/:id/edit" component={BillPay} />
            <Route path="/bill-pay" component={BillPay} />
            <Route path="/vendors" component={Vendors} />
            <Route path="/debit-notes/new" component={DebitNotes} />
            <Route path="/debit-notes" component={DebitNotes} />
            <Route path="/fixed-assets" component={FixedAssets} />
            <Route path="/budgets" component={Budgets} />
            <Route path="/expense-claims" component={ExpenseClaims} />
            <Route path="/cashflow-forecast" component={CashFlowForecast} />
            <Route path="/anomaly-detection" component={AnomalyDetection} />
            <Route path="/auto-reconcile">
              <RedirectTo to="/bank-reconciliation?tab=suggestions" />
            </Route>
            {/* WP-E (spec 3.14): one Assistant route; the former AI hub routes redirect. */}
            <Route path="/assistant" component={AIHub} />
            <Route path="/ai">
              <RedirectTo to="/assistant" />
            </Route>
            <Route path="/ai-inbox">
              <RedirectTo to="/assistant?tab=review" />
            </Route>
            <Route path="/month-end" component={MonthEndClose} />
            <Route path="/ai-cfo">
              <RedirectTo to="/assistant?tab=ask" />
            </Route>
            <Route path="/ai-features">
              <RedirectTo to="/assistant?tab=automations" />
            </Route>
            <Route path="/smart-assistant">
              <RedirectTo to="/assistant?tab=ask" />
            </Route>
            <Route path="/ai-chat">
              <RedirectTo to="/assistant?tab=ask" />
            </Route>
            <Route path="/advanced-analytics">
              <RedirectTo to="/analytics?view=advanced" />
            </Route>
            <Route path="/integrations">
              <RedirectTo to="/integrations-hub" />
            </Route>
            <Route path="/integrations-hub" component={IntegrationsHub} />
            <Route path="/notifications" component={Notifications} />
            {/* Spec 3.7: automatic reminder emails live in Payment reminders → Schedule. */}
            <Route path="/reminders">
              <RedirectTo to="/payment-chasing?tab=schedule" />
            </Route>
            <Route path="/feedback" component={Feedback} />
            <Route path="/analytics" component={AnalyticsHub} />
            <Route path="/bank-reconciliation" component={BankReconciliation} />
            <Route path="/bank-accounts" component={BankAccounts} />
            <Route path="/bank-feeds">
              <Redirect to={BANK_STATEMENT_ENTRY} replace />
            </Route>
            <Route path="/evidence-center" component={EvidenceCenter} />
            <Route path="/vat-filing" component={VATFiling} />
            <Route path="/vat-autopilot" component={VATAutopilot} />
            <Route path="/vat-bad-debt-relief" component={VatBadDebtRelief} />
            <Route path="/corporate-tax" component={CorporateTax} />
            <Route path="/team" component={TeamManagement} />
            <Route path="/history" component={History} />
            <Route path="/backup-restore" component={BackupRestore} />
            <Route path="/import" component={ImportWizard} />
            <Route path="/advanced-reports">
              <RedirectTo to="/analytics?view=reports" />
            </Route>
            <Route path="/document-vault" component={DocumentVault} />
            <Route path="/tax-return-archive" component={TaxReturnArchive} />
            <Route path="/compliance-calendar" component={ComplianceCalendar} />
            <Route path="/task-center" component={TaskCenter} />
            {/* WP-E: no news feed is connected yet; the route redirects until one exists. */}
            <Route path="/news-feed">
              <RedirectTo to="/compliance-calendar" />
            </Route>

            {/* Admin Routes */}
            {/* WP-E (spec 3.16): one platform admin page; the second dashboard redirects. */}
            <Route path="/admin/dashboard">
              <RedirectTo to="/admin/users" />
            </Route>
            {/* Legacy admin client pages were replaced by the /firm/clients portfolio (R15-09) */}
            <Route path="/admin/clients">
              <RedirectTo to="/firm/clients" />
            </Route>
            <Route path="/admin/clients/:id/documents">
              {(params) => <RedirectTo to={`/firm/clients/${params.id}?tab=documents`} />}
            </Route>
            <Route path="/admin/clients/:id/tasks">
              {(params) => <RedirectTo to={`/firm/clients/${params.id}?tab=tasks`} />}
            </Route>
            <Route path="/admin/clients/:id">
              {(params) => <RedirectTo to={`/firm/clients/${params.id}`} />}
            </Route>
            <Route path="/admin/documents" component={AdminDocuments} />
            <Route path="/admin/pricing" component={AdminPricing} />
            <Route path="/admin/growth" component={GrowthProspects} />
            <Route path="/admin/invitations" component={UserInvitations} />
            <Route path="/admin/import" component={ClientImport} />
            <Route path="/admin/activity-logs" component={ActivityLogs} />
            <Route path="/admin/users" component={Admin} />
            <Route path="/admin">
              <RedirectTo to="/admin/users" />
            </Route>

            {/* NRA Firm Management Center */}
            <Route path="/firm/command-center">
              <FirmRoute>
                <FirmCommandCenter />
              </FirmRoute>
            </Route>
            <Route path="/firm/value-ops">
              <FirmRoute>
                <ValueOps />
              </FirmRoute>
            </Route>
            <Route path="/firm/health">
              <FirmRoute>
                <FirmHealth />
              </FirmRoute>
            </Route>
            <Route path="/firm/clients/:companyId">
              <FirmRoute>
                <ClientProfile />
              </FirmRoute>
            </Route>
            <Route path="/firm/clients">
              <FirmRoute>
                <ClientPortfolio />
              </FirmRoute>
            </Route>
            <Route path="/firm/practice">
              <FirmRoute>
                <PracticeWorkspace />
              </FirmRoute>
            </Route>
            <Route path="/firm/staff">
              <FirmRoute>
                <StaffManagement />
              </FirmRoute>
            </Route>
            <Route path="/firm/bulk">
              <FirmRoute>
                <BulkOperations />
              </FirmRoute>
            </Route>
            <Route path="/firm/comms">
              <FirmRoute>
                <FirmComms />
              </FirmRoute>
            </Route>
            <Route path="/firm/document-chasing">
              <FirmRoute>
                <DocumentChasing />
              </FirmRoute>
            </Route>
            <Route path="/firm/email-intake">
              <FirmRoute>
                <EmailIntake />
              </FirmRoute>
            </Route>
            <Route path="/firm/analytics">
              <FirmRoute>
                <FirmAnalytics />
              </FirmRoute>
            </Route>
            <Route path="/firm/einvoicing-appointments">
              <FirmRoute>
                <EInvoicingAppointments />
              </FirmRoute>
            </Route>
            <Route path="/firm/pipeline">
              <FirmRoute>
                <LeadPipeline />
              </FirmRoute>
            </Route>

            {UiGallery ? <Route path={UI_GALLERY_PATH} component={UiGallery} /> : null}
            <Route component={NotFound} />
          </Switch>
        </Suspense>
      </WorkspaceLayout>
    </ProtectedRoute>
  );
}

export default function App() {
  const { locale, setLocale } = useI18n();

  useEffect(() => {
    // Initialize locale settings
    setLocale(locale);
  }, [locale, setLocale]);

  useEffect(() => {
    // App booted successfully — clear any stale-chunk reload guards so a future
    // deploy can trigger a fresh one-time recovery reload if needed.
    clearChunkReloadGuards();
  }, []);

  return (
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <ActiveCompanyProvider>
          <RTLProvider>
            <TooltipProvider>
              <Router />
              <DeferredInstallPrompt />
              <Toaster />
              <PeriodLockReasonDialog />
              <MfaStepUpDialog />
            </TooltipProvider>
          </RTLProvider>
        </ActiveCompanyProvider>
      </QueryClientProvider>
    </ErrorBoundary>
  );
}
