import { Suspense, lazy, useState } from "react";
import { useSearch } from "wouter";
import { T } from "@/components/layout/T";
import { Banknote, CalendarDays, FileText, Landmark, LogOut, PiggyBank, Users } from "lucide-react";
import { Tabs, TabsContent, TabsTrigger } from "@/components/ui/tabs";
import { ScrollTabs } from "@/components/ui/scroll-tabs";
import { PageHeader } from "@/components/ui/page-header";
import { useDefaultCompany } from "@/hooks/useDefaultCompany";
import { useCompanyPermission } from "@/hooks/useCompanyPermission";
import { useTranslation } from "@/lib/i18n";
import { useHr } from "./payroll/shared";
import { EmployeesTab } from "./payroll/EmployeesTab";
import { RunsTab } from "./payroll/RunsTab";
import { LeaveTab } from "./payroll/LeaveTab";
import { PayslipsTab } from "./payroll/PayslipsTab";
import { SettlementTab } from "./payroll/SettlementTab";
import { PensionTab } from "./payroll/PensionTab";

// WPS settings and file generation are rarely opened: keep them out of the Payroll chunk.
const WpsTab = lazy(() => import("./payroll/WpsTab").then((m) => ({ default: m.WpsTab })));

const PAYROLL_TABS = [
  { value: "runs", label: "hr.tab.runs", icon: Banknote },
  { value: "employees", label: "hr.tab.employees", icon: Users },
  { value: "leave", label: "hr.tab.leave", icon: CalendarDays },
  { value: "payslips", label: "hr.tab.payslips", icon: FileText },
  { value: "settlement", label: "hr.tab.settlement", icon: LogOut },
  { value: "wps", label: "hr.tab.wps", icon: Landmark },
  { value: "pension", label: "hr.tab.pension", icon: PiggyBank },
] as const;

type PayrollTab = (typeof PAYROLL_TABS)[number]["value"];

function payrollTabFromSearch(search: string): PayrollTab {
  const tab = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search).get("tab");
  return PAYROLL_TABS.some((item) => item.value === tab) ? (tab as PayrollTab) : "runs";
}

/**
 * Payroll & WPS (W3-D): runs, employees, leave, payslips, end-of-service
 * settlement and WPS. Each tab lives in client/src/pages/payroll/.
 */
export default function Payroll() {
  const { tx } = useHr();
  const { companyId, isLoading } = useDefaultCompany();
  const { canRead } = useCompanyPermission();
  const { t } = useTranslation();
  const search = useSearch();
  const [activeTab, setActiveTab] = useState<PayrollTab>(() => payrollTabFromSearch(search));
  const [appliedSearch, setAppliedSearch] = useState(search);
  if (appliedSearch !== search) {
    setAppliedSearch(search);
    setActiveTab(payrollTabFromSearch(search));
  }

  if (isLoading) {
    return (
      <div className="flex h-64 items-center justify-center text-muted-foreground">
        {tx("hr.loading")}
      </div>
    );
  }
  if (!companyId) {
    return (
      <div className="flex h-64 items-center justify-center text-muted-foreground">
        <T k="pages.pleaseCreateACompanyFirst" />
      </div>
    );
  }

  // X6b: payroll data needs payroll.manage or payroll.approve; a viewer gets a notice, not 403s.
  if (!canRead("payroll.manage") && !canRead("payroll.approve")) {
    return (
      <div className="space-y-6">
        <PageHeader
          eyebrow={tx("hr.eyebrow")}
          title={tx("hr.title")}
          description={tx("hr.subtitle")}
        />
        <div
          role="note"
          data-testid="payroll-no-access"
          className="rounded-lg border bg-muted/40 p-4 text-sm"
        >
          <p className="font-medium">{t["pages.payrollNoAccessTitle"]}</p>
          <p className="mt-1 text-muted-foreground">{t["pages.payrollNoAccessBody"]}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow={tx("hr.eyebrow")}
        title={tx("hr.title")}
        description={tx("hr.subtitle")}
      />
      <Tabs
        value={activeTab}
        onValueChange={(value) => setActiveTab(value as PayrollTab)}
        className="space-y-4"
      >
        {/* 3 primary tabs (runs, employees, leave) + 1 "More" trigger (4 visible slots). */}
        <ScrollTabs
          maxVisible={4}
          value={activeTab}
          onValueChange={(value) => setActiveTab(value as PayrollTab)}
          moreLabel={tx("hr.tab.more")}
          aria-label={tx("hr.tabsLabel")}
          data-testid="payroll-tabs"
        >
          {PAYROLL_TABS.map(({ value, label, icon: Icon }) => (
            <TabsTrigger key={value} value={value} data-testid={`payroll-tab-${value}`}>
              <Icon className="h-3.5 w-3.5" aria-hidden />
              {tx(label)}
            </TabsTrigger>
          ))}
        </ScrollTabs>
        <TabsContent value="runs">
          <RunsTab companyId={companyId} />
        </TabsContent>
        <TabsContent value="employees">
          <EmployeesTab companyId={companyId} />
        </TabsContent>
        <TabsContent value="leave">
          <LeaveTab companyId={companyId} />
        </TabsContent>
        <TabsContent value="payslips">
          <PayslipsTab companyId={companyId} />
        </TabsContent>
        <TabsContent value="settlement">
          <SettlementTab companyId={companyId} />
        </TabsContent>
        <TabsContent value="wps">
          <Suspense fallback={null}>
            <WpsTab companyId={companyId} />
          </Suspense>
        </TabsContent>
        <TabsContent value="pension">
          <PensionTab companyId={companyId} />
        </TabsContent>
      </Tabs>
    </div>
  );
}
