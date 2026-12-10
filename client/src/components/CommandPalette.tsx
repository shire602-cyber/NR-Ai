import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { routeIsDisabled, useDisabledFeatures } from "@/hooks/useDisabledFeatures";
import { useLocation } from "wouter";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from "@/components/ui/command";
import {
  Home,
  FileText,
  Receipt,
  BookMarked,
  Users,
  BarChart3,
  Wallet,
  CreditCard,
  FileSpreadsheet,
  Settings,
  Plus,
  Camera,
  Clock,
  Store,
} from "lucide-react";
import { useNavGroups } from "@/components/layout/useNavGroups";
import { isCustomerOnlyRoute } from "@/lib/route-config";
import { filterSettingsNavByPlan, SETTINGS_NAV } from "@/components/layout/settings-nav";
import { Badge } from "@/components/ui/badge";
import {
  interpretPaletteQuery,
  paletteFilter,
  pushPaletteRecent,
  readPaletteRecents,
  searchPaletteRecords,
  type PaletteRecent,
  type PaletteRecord,
} from "@/lib/commandPaletteRecords";
import { useDefaultCompany } from "@/hooks/useDefaultCompany";
import { useSubscription } from "@/hooks/useSubscription";
import { formatMessage, useTranslation } from "@/lib/i18n";
import { useCatalogText } from "@/lib/reportCatalogText";
import { apiRequest } from "@/lib/queryClient";
import {
  fetchReportCatalogDiscovery,
  reportCatalogDiscoveryQueryKey,
  type ReportCatalogDiscovery,
} from "@/lib/reportCatalogApi";
import {
  readyReportCatalog,
  getPreferredReportPersona,
  getPreferredReportWorkflowSearch,
  reportPersonaHref,
  type ReportCommandIcon,
} from "@/lib/reportCatalog";

const PALETTE_REPORT_RESULT_LIMIT = 8;

interface PaletteItem {
  id: string;
  label: string;
  description?: string;
  group: "Go to" | "Reports" | "Actions" | "Settings";
  icon: React.ComponentType<{ className?: string }>;
  href?: string;
  action?: () => void | Promise<void>;
  shortcut?: string;
  keywords?: string;
}

// D2b (CTO 11): palette groups and items read the nav / report catalogs in the UI locale.
const PALETTE_GROUP_KEYS: Record<PaletteItem["group"], string> = {
  "Go to": "shell.cmdGroupNavigate",
  Reports: "shell.cmdGroupReports",
  Actions: "shell.cmdGroupActions",
  Settings: "shell.cmdGroupSettings",
};

const PALETTE_SHORTCUTS: Record<string, string> = {
  "nav-dashboard": "g d",
  "nav-invoices": "g i",
  "nav-journal": "g j",
  "nav-reports": "g r",
};

const PALETTE_ITEM_KEYS: Record<string, string> = {
  "nav-vat-bad-debt-relief": "shell.cmdBadDebtRelief",
};

function navItemId(href: string): string {
  return `nav-${href.replace(/^\//, "").replace(/\//g, "-")}`;
}

interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const reportCommandIcons: Record<ReportCommandIcon, PaletteItem["icon"]> = {
  barChart: BarChart3,
  book: BookMarked,
  creditCard: CreditCard,
  fileSpreadsheet: FileSpreadsheet,
  fileText: FileText,
  receipt: Receipt,
  users: Users,
  wallet: Wallet,
};

function reportWorkflowSearchScore(item: PaletteItem, normalizedSearch: string): number {
  if (item.group !== "Reports" || !normalizedSearch) return 0;

  const label = item.label.toLowerCase();
  const description = item.description?.toLowerCase() ?? "";
  const haystack = `${label} ${description} ${item.keywords ?? ""}`.toLowerCase();
  let score = haystack.includes(normalizedSearch) ? 100 : 0;

  for (const term of normalizedSearch.split(/\s+/).filter(Boolean)) {
    if (label.includes(term)) score += 20;
    if (description.includes(term)) score += 10;
    if (haystack.includes(term)) score += 5;
  }

  return score;
}

export function CommandPalette({ open, onOpenChange }: CommandPaletteProps) {
  const [, navigate] = useLocation();
  const { companyId: selectedCompanyId } = useDefaultCompany();
  const { canWrite } = useSubscription();
  const { t } = useTranslation();
  const tt = t as Record<string, string>;
  const { allGroups, userType } = useNavGroups();
  const disabledFeatures = useDisabledFeatures();
  const ct = useCatalogText();
  // R3 (CTO 17): controlled query so the palette can echo its interpretation, show records,
  // and keep the empty state to Recent + Actions.
  const [search, setSearch] = useState("");
  const [recents, setRecents] = useState<PaletteRecent[]>([]);
  // Reset the query and reload recents when the palette opens or closes (state adjusted
  // during render, React's pattern for deriving state from a prop change).
  const [lastOpen, setLastOpen] = useState(open);
  if (open !== lastOpen) {
    setLastOpen(open);
    if (open) setRecents(readPaletteRecents());
    else setSearch("");
  }
  const trimmedSearch = search.trim();
  const recordSearchEnabled = open && !!selectedCompanyId && trimmedSearch.length >= 2;
  const paletteInvoicesQuery = useQuery<any[]>({
    queryKey: ["/api/companies", selectedCompanyId, "invoices"],
    queryFn: () => apiRequest("GET", `/api/companies/${selectedCompanyId}/invoices?all=true`),
    enabled: recordSearchEnabled,
    staleTime: 60_000,
    retry: false,
  });
  const paletteCustomersQuery = useQuery<any[]>({
    queryKey: ["/api/companies", selectedCompanyId, "customer-contacts"],
    enabled: recordSearchEnabled,
    staleTime: 60_000,
    retry: false,
  });
  const paletteVendorsQuery = useQuery<any[]>({
    queryKey: ["/api/companies", selectedCompanyId, "vendors"],
    enabled: recordSearchEnabled,
    staleTime: 60_000,
    retry: false,
  });
  const reportCatalogDiscoveryQuery = useQuery<ReportCatalogDiscovery>({
    queryKey: reportCatalogDiscoveryQueryKey(null),
    queryFn: () => fetchReportCatalogDiscovery(),
    enabled: open,
    staleTime: 5 * 60_000,
    retry: 1,
  });
  const syncedReportCatalog = reportCatalogDiscoveryQuery.data;
  const commandReadyReports = (syncedReportCatalog?.reports ?? readyReportCatalog).filter(
    (report) => report.status !== "planned"
  );
  const preferredReportPersona = getPreferredReportPersona() ?? "all";
  const preferredReportWorkflowSearch = getPreferredReportWorkflowSearch(preferredReportPersona)
    .trim()
    .toLowerCase();
  const reportLinkFor = (report: (typeof commandReadyReports)[number]) => {
    const reportActionPersona =
      preferredReportPersona !== "all" && report.personas.includes(preferredReportPersona)
        ? preferredReportPersona
        : (report.personas[0] ?? "owner");
    const syncedContext =
      syncedReportCatalog?.reportActionContexts.find(
        (context) => context.reportId === report.id && context.persona === reportActionPersona
      ) ??
      syncedReportCatalog?.reportActionContexts.find((context) => context.reportId === report.id);
    return syncedContext?.reportHref ?? reportPersonaHref(report, reportActionPersona) ?? null;
  };

  // Same rule as the mobile More sheet: client-portal users never see customer-only routes.
  const hiddenForUser = (href: string) => userType === "client" && isCustomerOnlyRoute(href);
  const seenHrefs = new Set<string>();
  const goToItems: PaletteItem[] = [];
  const addGoToItem = (item: Omit<PaletteItem, "group" | "shortcut">) => {
    if (!item.href || seenHrefs.has(item.href) || hiddenForUser(item.href)) return;
    seenHrefs.add(item.href);
    goToItems.push({
      ...item,
      group: "Go to",
      shortcut: PALETTE_SHORTCUTS[item.id],
    });
  };

  addGoToItem({
    id: "nav-dashboard",
    label: tt["shell.cmdDashboard"] ?? "shell.cmdDashboard",
    icon: Home,
    href: "/dashboard",
  });

  for (const group of allGroups) {
    if (group.key === "settings") continue;
    if (group.url) {
      addGoToItem({
        id: navItemId(group.url),
        label: tt[group.titleKey] ?? group.titleKey,
        icon: group.icon,
        href: group.url,
      });
    }
    for (const item of group.items) {
      addGoToItem({
        id: navItemId(item.url),
        label: tt[item.titleKey] ?? item.titleKey,
        icon: item.icon ?? group.icon,
        href: item.url,
      });
    }
  }

  const settingsItems: PaletteItem[] = [];
  for (const item of filterSettingsNavByPlan(SETTINGS_NAV, canWrite)) {
    // Settings has its own list: a page that is also a Go-to entry (e-invoicing) stays here too.
    if (routeIsDisabled(item.href, disabledFeatures) || hiddenForUser(item.href)) continue;
    settingsItems.push({
      id: `settings-${item.key}`,
      label: tt[item.labelKey] ?? item.labelKey,
      group: "Settings",
      icon: Settings,
      href: item.href,
    });
  }

  const quickActions: PaletteItem[] = [
    {
      id: "action-new-invoice",
      label: tt["shell.cmdActionNewInvoice"],
      group: "Actions",
      icon: Plus,
      href: "/invoices?new=1",
      keywords: "create add invoice",
    },
    {
      id: "action-scan-receipt",
      label: tt["shell.cmdActionScanReceipt"],
      group: "Actions",
      icon: Camera,
      href: "/receipts?upload=1",
      keywords: "create add receipt expense",
    },
    {
      id: "action-new-journal",
      label: tt["shell.cmdNewJournalEntry"],
      group: "Actions",
      icon: Plus,
      href: "/journal?new=1",
      keywords: "create add journal entry",
    },
  ];

  const allItems: PaletteItem[] = [
    ...goToItems,
    ...commandReadyReports.map((report): PaletteItem => {
      return {
        id: `report-${report.id}`,
        label: ct("report", report.id, "name", report.name),
        group: "Reports",
        icon: reportCommandIcons[report.commandIcon],
        href: reportLinkFor(report) ?? reportPersonaHref(report, preferredReportPersona),
        description: `${ct("category", report.category, "label", report.category)} · ${ct("report", report.id, "comparison", report.comparison)} · ${ct("report", report.id, "automation", report.automation)}`,
        keywords: `${report.commandKeywords} ${report.decisionQuestion}`,
      };
    }),
    ...quickActions,
    ...settingsItems,
  ];

  // T-320: entries for features this deployment excludes (DISABLED_FEATURES) are not offered.
  const items = disabledFeatures.length
    ? allItems.filter((item) => !item.href || !routeIsDisabled(item.href, disabledFeatures))
    : allItems;

  const orderedItems = preferredReportWorkflowSearch
    ? items
        .map((item, index) => ({
          item,
          index,
          score: reportWorkflowSearchScore(item, preferredReportWorkflowSearch),
        }))
        .sort((a, b) => {
          if (a.item.group !== b.item.group) return a.index - b.index;
          if (a.item.group !== "Reports") return a.index - b.index;
          return b.score - a.score || a.index - b.index;
        })
        .map(({ item }) => item)
    : items;

  const grouped = orderedItems.reduce<Record<string, PaletteItem[]>>((acc, item) => {
    (acc[item.group] ??= []).push(item);
    return acc;
  }, {});
  // T-807: a search shows direct report entries only, capped so the list stays scannable.
  if (trimmedSearch && grouped.Reports) {
    grouped.Reports = grouped.Reports.filter(
      (item) =>
        paletteFilter(
          `${item.label} ${item.description ?? ""} ${item.keywords ?? ""}`,
          trimmedSearch
        ) > 0
    ).slice(0, PALETTE_REPORT_RESULT_LIMIT);
  }

  const readyReportIds = new Set(commandReadyReports.map((report) => report.id as string));
  const localizeItem = (item: PaletteItem): PaletteItem => {
    const key = PALETTE_ITEM_KEYS[item.id];
    if (key && tt[key]) return { ...item, label: tt[key] };
    if (item.id.startsWith("report-")) {
      const reportId = item.id.slice("report-".length);
      if (readyReportIds.has(reportId)) {
        return {
          ...item,
          label: ct("report", reportId, "name", item.label),
        };
      }
    }
    return item;
  };

  const handleSelect = (item: PaletteItem) => {
    onOpenChange(false);
    if (item.href) {
      setRecents(
        pushPaletteRecent({ id: item.id, label: item.label, href: item.href, kind: "page" })
      );
      navigate(item.href);
    }
    void item.action?.();
  };

  const recordTypeLabel: Record<PaletteRecord["kind"], string> = {
    invoice: tt["shell.cmdRecordInvoice"],
    customer: tt["shell.cmdRecordCustomer"],
    vendor: tt["shell.cmdRecordVendor"],
  };
  const recordIcon: Record<PaletteRecord["kind"], PaletteItem["icon"]> = {
    invoice: FileText,
    customer: Users,
    vendor: Store,
  };
  const recordResults = recordSearchEnabled
    ? searchPaletteRecords(trimmedSearch, {
        invoices: Array.isArray(paletteInvoicesQuery.data) ? paletteInvoicesQuery.data : [],
        customers: Array.isArray(paletteCustomersQuery.data) ? paletteCustomersQuery.data : [],
        vendors: Array.isArray(paletteVendorsQuery.data) ? paletteVendorsQuery.data : [],
      })
    : [];
  const interpreted = interpretPaletteQuery(trimmedSearch);
  const echoTemplate =
    interpreted.kind === "documentNumber"
      ? tt["shell.cmdEchoDocumentNumber"]
      : interpreted.kind === "amount"
        ? tt["shell.cmdEchoAmount"]
        : interpreted.kind === "trn"
          ? tt["shell.cmdEchoTrn"]
          : tt["shell.cmdEchoText"];
  const handleSelectRecord = (record: PaletteRecord) => {
    onOpenChange(false);
    setRecents(
      pushPaletteRecent({
        id: record.id,
        label: record.title,
        href: record.href,
        kind: record.kind,
      })
    );
    navigate(record.href);
  };
  const handleSelectRecent = (recent: PaletteRecent) => {
    onOpenChange(false);
    setRecents(pushPaletteRecent(recent));
    navigate(recent.href);
  };
  const renderPaletteItem = (sourceItem: PaletteItem) => {
    // Localized label/description; the English text stays searchable via keywords.
    const item = {
      ...localizeItem(sourceItem),
      keywords: [sourceItem.label, sourceItem.description, sourceItem.keywords]
        .filter(Boolean)
        .join(" "),
    };
    const Icon = item.icon;
    return (
      <CommandItem
        key={item.id}
        value={`${item.label} ${item.description ?? ""} ${item.keywords ?? ""}`}
        onSelect={() => handleSelect(item)}
        data-testid={`command-item-${item.id}`}
      >
        <Icon className="h-4 w-4 text-muted-foreground" />
        <span className="min-w-0 flex-1">
          <span className="block truncate">{item.label}</span>
          {item.description ? (
            <span className="mt-0.5 block truncate text-xs text-muted-foreground">
              {item.description}
            </span>
          ) : null}
        </span>
        {item.shortcut && <CommandShortcut>{item.shortcut}</CommandShortcut>}
      </CommandItem>
    );
  };

  return (
    <CommandDialog open={open} onOpenChange={onOpenChange} commandProps={{ filter: paletteFilter }}>
      <CommandInput
        placeholder={t["components.commandSearchPlaceholder"]}
        value={search}
        onValueChange={setSearch}
        data-testid="command-palette-input"
      />
      {trimmedSearch ? (
        <p
          className="border-b border-border px-3 py-2 text-caption text-muted-foreground"
          aria-live="polite"
          data-testid="command-palette-echo"
          data-query-kind={interpreted.kind}
        >
          {formatMessage(echoTemplate, { query: `\u2068${trimmedSearch}\u2069` })}
        </p>
      ) : null}
      <CommandList label={t["shell.cmdListLabel"]}>
        <CommandEmpty>{t["components.commandNoResults"]}</CommandEmpty>
        {!trimmedSearch ? (
          <>
            {/* Empty state (CTO 17): Recent, then the everyday actions, then pages. */}
            {recents.length > 0 ? (
              // Spec 3.5: recent items are chips (still cmdk options, so arrows + Enter work).
              <CommandGroup
                heading={tt["shell.cmdGroupRecent"]}
                data-testid="command-group-recent"
                className="[&_[cmdk-group-items]]:flex [&_[cmdk-group-items]]:flex-wrap [&_[cmdk-group-items]]:gap-1.5 [&_[cmdk-group-items]]:px-1 [&_[cmdk-group-items]]:pb-1"
              >
                {recents.map((recent) => (
                  <CommandItem
                    key={`recent-${recent.id}`}
                    value={`recent ${recent.label} ${recent.id}`}
                    onSelect={() => handleSelectRecent(recent)}
                    data-testid={`command-recent-${recent.id}`}
                    className="h-8 max-w-full gap-1.5 rounded-full border border-border px-3 py-0 text-small"
                  >
                    <Clock className="h-3.5 w-3.5 text-muted-foreground" />
                    <span className="min-w-0 max-w-[16rem] truncate" dir="auto">
                      {recent.label}
                    </span>
                    {recent.kind && recent.kind !== "page" ? (
                      <Badge variant="outline" className="shrink-0 font-normal">
                        {recordTypeLabel[recent.kind]}
                      </Badge>
                    ) : null}
                  </CommandItem>
                ))}
              </CommandGroup>
            ) : null}
            {(grouped.Actions ?? []).length > 0 ? (
              <CommandGroup
                heading={tt["shell.cmdGroupActions"]}
                data-testid="command-group-actions"
              >
                {(grouped.Actions ?? []).map(renderPaletteItem)}
              </CommandGroup>
            ) : null}
            <CommandSeparator />
            <CommandGroup heading={tt[PALETTE_GROUP_KEYS["Go to"]]}>
              {(grouped["Go to"] ?? []).map(renderPaletteItem)}
            </CommandGroup>
            {(grouped.Settings ?? []).length > 0 ? (
              <>
                <CommandSeparator />
                <CommandGroup heading={tt[PALETTE_GROUP_KEYS.Settings]}>
                  {(grouped.Settings ?? []).map(renderPaletteItem)}
                </CommandGroup>
              </>
            ) : null}
          </>
        ) : (
          <>
            {recordResults.length > 0 ? (
              <CommandGroup
                heading={tt["shell.cmdGroupRecords"]}
                data-testid="command-group-records"
              >
                {recordResults.map((record) => {
                  const Icon = recordIcon[record.kind];
                  return (
                    <CommandItem
                      key={record.id}
                      // Records are already matched (amounts, TRNs too); carry the query so the filter keeps them.
                      value={`record ${record.id} ${record.title} ${record.subtitle ?? ""} ${trimmedSearch}`}
                      onSelect={() => handleSelectRecord(record)}
                      data-testid={`command-record-${record.id}`}
                    >
                      <Icon className="h-4 w-4 text-muted-foreground" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate" dir="auto">
                          {record.title}
                        </span>
                        {record.subtitle ? (
                          <span
                            className="mt-0.5 block truncate text-xs text-muted-foreground"
                            dir="auto"
                          >
                            {record.subtitle}
                          </span>
                        ) : null}
                      </span>
                      <Badge variant="outline" className="shrink-0 font-normal">
                        {recordTypeLabel[record.kind]}
                      </Badge>
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            ) : null}
            {Object.entries(grouped)
              .filter(([, groupItems]) => groupItems.length > 0)
              .map(([group, groupItems], groupIdx) => (
                <div key={group}>
                  {(groupIdx > 0 || recordResults.length > 0) && <CommandSeparator />}
                  <CommandGroup
                    heading={tt[PALETTE_GROUP_KEYS[group as PaletteItem["group"]]] ?? group}
                    data-testid={group === "Actions" ? "command-group-actions" : undefined}
                  >
                    {groupItems.map(renderPaletteItem)}
                  </CommandGroup>
                </div>
              ))}
          </>
        )}
      </CommandList>
    </CommandDialog>
  );
}
