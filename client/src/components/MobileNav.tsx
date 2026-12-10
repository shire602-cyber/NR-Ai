import { useLocation } from "wouter";
import {
  LayoutDashboard,
  FileText,
  Camera,
  BarChart3,
  MoreHorizontal,
  ChevronRight,
  Languages,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useSessionActions } from "@/hooks/useSessionActions";
import { routeIsDisabled, useDisabledFeatures } from "@/hooks/useDisabledFeatures";
import { useState, useCallback } from "react";
import { useIsMobile } from "@/hooks/use-mobile";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { useTranslation } from "@/lib/i18n";
import { useNavGroups } from "@/components/layout/useNavGroups";
import {
  CLIENT_PORTAL_COMPLIANCE_ITEMS,
  CLIENT_PORTAL_DOCUMENT_ITEMS,
  SETTINGS_GROUP,
  itemIsActive,
  splitNavItems,
  type ClientPortalItem,
  type NavGroup,
  type NavSubItem,
} from "@/components/layout/nav-config";

interface NavItem {
  label: string;
  /** i18n key in the shell namespace; `label` is the English fallback */
  labelKey?: string;
  icon: React.ComponentType<{ className?: string }>;
  href: string;
  /** If true, this item opens the "more" sheet instead of navigating */
  isMore?: boolean;
}

const navItems: NavItem[] = [
  { label: "Dashboard", labelKey: "shell.navDashboard", icon: LayoutDashboard, href: "/dashboard" },
  { label: "Invoices", labelKey: "shell.navInvoices", icon: FileText, href: "/invoices" },
  { label: "Receipts", labelKey: "shell.navReceipts", icon: Camera, href: "/receipts" },
  { label: "Reports", labelKey: "shell.navReports", icon: BarChart3, href: "/reports" },
  { label: "More", labelKey: "shell.navMore", icon: MoreHorizontal, href: "#", isMore: true },
];

interface MoreRow {
  key: string;
  label: string;
  href: string;
  icon: LucideIcon;
  testId?: string;
  matches?: string[];
  exactMatch?: boolean;
}

interface MoreSection {
  key: string;
  heading: string;
  rows: MoreRow[];
}

/** Destinations already on the bottom bar are not repeated in the More sheet. */
const TAB_HREFS = new Set(["/dashboard", "/invoices", "/receipts", "/reports"]);

function toMoreRow(group: NavGroup, item: NavSubItem, label: (key: string) => string): MoreRow {
  return {
    key: item.key ?? item.url,
    label: label(item.titleKey),
    href: item.url,
    icon: item.icon ?? group.icon,
    testId: `mobile-more-${item.testId ?? item.titleKey}`,
    matches: item.matches,
  };
}

/**
 * Spec 3.5: the More sheet lists the sidebar's groups (same headings, same order) as a single
 * column of 44 px rows — icon, full label, chevron — so no label is ever truncated. Single
 * destinations (Inventory, Payroll, Assistant, Settings) lead under "Workspace". Everyday items
 * come first; specialist items mirror the desktop sidebar split behind "All sections".
 */
function buildMoreSections(
  groups: NavGroup[],
  label: (key: string) => string
): { core: MoreSection[]; specialist: MoreSection[] } {
  const direct: MoreRow[] = groups
    .filter((g) => g.url && !TAB_HREFS.has(g.url))
    .map((g) => ({
      key: g.key,
      label: label(g.titleKey),
      href: g.url!,
      icon: g.icon,
      testId: `mobile-more-${g.key}`,
      matches: g.matches,
    }));
  const coreGrouped: MoreSection[] = [];
  const specialist: MoreSection[] = [];
  for (const g of groups) {
    if (g.url) continue;
    const { core: coreItems, specialist: specialistItems } = splitNavItems(g.items);
    const coreRows = coreItems
      .filter((item) => !TAB_HREFS.has(item.url))
      .map((item) => toMoreRow(g, item, label));
    if (coreRows.length > 0) {
      coreGrouped.push({
        key: g.key,
        heading: label(g.titleKey),
        rows: coreRows,
      });
    }
    const specialistRows = specialistItems
      .filter((item) => !TAB_HREFS.has(item.url))
      .map((item) => toMoreRow(g, item, label));
    if (specialistRows.length > 0) {
      specialist.push({
        key: g.key,
        heading: label(g.titleKey),
        rows: specialistRows,
      });
    }
  }
  const core: MoreSection[] =
    direct.length > 0
      ? [{ key: "workspace", heading: label("shell.nav.workspace"), rows: direct }, ...coreGrouped]
      : coreGrouped;
  return { core, specialist };
}

function clientItemToMoreRow(item: ClientPortalItem, label: (key: string) => string): MoreRow {
  return {
    key: item.url,
    label: label(item.titleKey),
    href: item.url,
    icon: item.icon,
    testId: `mobile-more-${item.titleKey}`,
    exactMatch: true,
  };
}

function buildClientMoreSections(
  complianceHeading: string,
  label: (key: string) => string,
  disabled: readonly string[]
): MoreSection[] {
  const sections: MoreSection[] = [
    {
      key: "documents",
      heading: label("shell.sidebarDocuments"),
      rows: CLIENT_PORTAL_DOCUMENT_ITEMS.map((item) => clientItemToMoreRow(item, label)),
    },
    {
      key: "compliance",
      heading: complianceHeading,
      rows: CLIENT_PORTAL_COMPLIANCE_ITEMS.map((item) => clientItemToMoreRow(item, label)),
    },
    {
      key: "workspace",
      heading: label("shell.sidebarWorkspace"),
      rows: [
        {
          key: SETTINGS_GROUP.key,
          label: label(SETTINGS_GROUP.titleKey),
          href: SETTINGS_GROUP.url!,
          icon: SETTINGS_GROUP.icon,
          testId: `mobile-more-${SETTINGS_GROUP.key}`,
          exactMatch: true,
        },
      ],
    },
  ];
  return sections
    .map((section) => ({
      ...section,
      rows: section.rows.filter((row) => !routeIsDisabled(row.href, disabled)),
    }))
    .filter((section) => section.rows.length > 0);
}

/**
 * Mobile Bottom Navigation Bar
 *
 * Renders a fixed bottom tab bar on mobile screens (< 768px).
 * Uses wouter for navigation, consistent with the rest of the app.
 * The "More" tab opens a bottom sheet with additional navigation links.
 */
export function MobileNav() {
  const isMobile = useIsMobile();
  return isMobile ? <MobileNavBar /> : null;
}

function MobileNavBar() {
  const [location, setLocation] = useLocation();
  const [moreOpen, setMoreOpen] = useState(false);
  const [specialistOpen, setSpecialistOpen] = useState(false);
  const { t } = useTranslation();
  const { allGroups, userType } = useNavGroups();
  const disabled = useDisabledFeatures();
  const fullLocation = location + window.location.search;
  const label = (key: string) => (t as Record<string, string>)[key] ?? key;
  const { core, specialist } =
    userType === "client"
      ? {
          core: buildClientMoreSections(t.compliance ?? "Compliance", label, disabled),
          specialist: [] as MoreSection[],
        }
      : buildMoreSections(allGroups, label);
  const specialistHasActive = specialist.some((section) =>
    section.rows.some((row) => itemIsActive(location, { url: row.href, matches: row.matches }))
  );
  const expanded = specialistOpen || specialistHasActive;
  const { toggleLanguage, locale } = useSessionActions();
  const text = (item: { label: string; labelKey?: string }) =>
    item.labelKey ? t[item.labelKey] || item.label : item.label;

  const handleOpenChange = useCallback((open: boolean) => {
    setMoreOpen(open);
    if (!open) setSpecialistOpen(false);
  }, []);

  const handleMoreLink = useCallback(
    (href: string) => {
      handleOpenChange(false);
      setLocation(href);
    },
    [handleOpenChange, setLocation]
  );

  const renderMoreRow = (row: MoreRow) => {
    const Icon = row.icon;
    const active = row.exactMatch
      ? fullLocation === row.href || fullLocation.startsWith(row.href + "/")
      : itemIsActive(location, { url: row.href, matches: row.matches });
    return (
      <li key={row.key}>
        <button
          type="button"
          onClick={() => handleMoreLink(row.href)}
          className={cn("mobile-nav-more-row", active && "mobile-nav-more-row--active")}
          aria-current={active ? "page" : undefined}
          data-testid={row.testId}
        >
          <Icon className="mobile-nav-more-icon" aria-hidden />
          <span className="mobile-nav-more-label">{row.label}</span>
          <ChevronRight className="mobile-nav-more-chevron rtl:rotate-180" aria-hidden />
        </button>
      </li>
    );
  };

  const isActive = (href: string) => {
    if (href === "#") return moreOpen;
    // While the More sheet is open it is the only active tab.
    if (moreOpen) return false;
    return location === href || location.startsWith(href + "/") || location.startsWith(href + "?");
  };

  return (
    <Sheet open={moreOpen} onOpenChange={handleOpenChange}>
      <SheetContent
        side="bottom"
        aria-describedby={undefined}
        className="max-h-[80dvh] overflow-y-auto overscroll-contain rounded-t-2xl pb-[max(1.25rem,env(safe-area-inset-bottom))]"
      >
        <SheetHeader className="mb-4">
          <SheetTitle>{t["shell.navMore"]}</SheetTitle>
        </SheetHeader>
        <nav aria-label={t["shell.moreSectionWorkspace"]} data-testid="mobile-more-nav">
          {core.map((section) => (
            <section key={section.key} className="mobile-nav-more-group">
              <h2 className="mobile-nav-more-heading">{section.heading}</h2>
              <ul className="mobile-nav-more-rows">{section.rows.map(renderMoreRow)}</ul>
            </section>
          ))}
          {specialist.length > 0 ? (
            <div className="mobile-nav-more-section">
              <button
                type="button"
                onClick={() => setSpecialistOpen((prev) => !prev)}
                className="mobile-nav-more-row"
                aria-expanded={expanded}
                aria-controls="mobile-more-specialist"
                data-testid="mobile-more-all-sections"
              >
                <span className="mobile-nav-more-label">{t["shell.moreAllSections"]}</span>
                <ChevronRight
                  className={cn(
                    "mobile-nav-more-chevron transition-transform duration-150",
                    expanded ? "rotate-90 rtl:-rotate-90" : "rtl:rotate-180"
                  )}
                  aria-hidden
                />
              </button>
              <div
                id="mobile-more-specialist"
                data-testid="mobile-more-specialist"
                hidden={!expanded}
                className="mt-2"
              >
                {specialist.map((section) => (
                  <section key={section.key} className="mobile-nav-more-group">
                    <h2 className="mobile-nav-more-heading">{section.heading}</h2>
                    <ul className="mobile-nav-more-rows">{section.rows.map(renderMoreRow)}</ul>
                  </section>
                ))}
              </div>
            </div>
          ) : null}
        </nav>
        {/* On phones the sidebar is hidden, so the single language switch lives here; theme and logout live in AccountMenu. */}
        <div className="mobile-nav-more-section" data-testid="mobile-account-actions">
          <ul className="mobile-nav-more-rows" aria-label={t["shell.accountMenu"]}>
            <li>
              <button
                type="button"
                onClick={toggleLanguage}
                className="mobile-nav-more-row"
                data-testid="mobile-language-toggle"
              >
                <Languages className="mobile-nav-more-icon" aria-hidden />
                <span className="mobile-nav-more-label" lang={locale === "en" ? "ar" : "en"}>
                  {locale === "en" ? "العربية" : "English"}
                </span>
              </button>
            </li>
          </ul>
        </div>
      </SheetContent>

      {/* Bottom tab bar */}
      <nav className="mobile-nav" role="navigation" aria-label={t["shell.mainNavigation"]}>
        {navItems.map((item) => {
          const Icon = item.icon;
          const active = isActive(item.href);

          const tab = (
            <button
              key={item.href}
              type="button"
              onClick={item.isMore ? undefined : () => setLocation(item.href)}
              className={`mobile-nav-tab ${active ? "mobile-nav-tab--active" : ""}`}
              aria-current={active && !item.isMore ? "page" : undefined}
              aria-label={text(item)}
            >
              {/* Spec 3.21: active = brand icon + label; no filled pill behind the icon. */}
              <div className="mobile-nav-tab-icon">
                <Icon className="h-5 w-5" />
              </div>
              <span className="mobile-nav-tab-label">{text(item)}</span>
            </button>
          );
          return item.isMore ? (
            <SheetTrigger key={item.href} asChild>
              {tab}
            </SheetTrigger>
          ) : (
            tab
          );
        })}
      </nav>
    </Sheet>
  );
}
