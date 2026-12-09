import { useState, useEffect, useRef, type ReactNode } from "react";
import {
  LayoutDashboard,
  BarChart3,
  ChevronDown,
  Languages,
  FolderArchive,
  FileStack,
  CalendarDays,
  ListTodo,
  ClipboardList,
  Lock,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { Link, useLocation } from "wouter";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  useSidebar,
} from "@/components/ui/sidebar";
import { cn } from "@/lib/utils";
import { useTranslation, useI18n } from "@/lib/i18n";
import { useRTL } from "@/components/RTLProvider";
import { CompanySwitcher } from "@/components/CompanySwitcher";
import { BrandMark, ProductWordmark } from "@/components/BrandMark";
import { useCurrentUser } from "@/hooks/useCurrentUser";
import { useCompanyPermission } from "@/hooks/useCompanyPermission";
import { useSubscription } from "@/hooks/useSubscription";
import { featureForRoute } from "@/lib/plan-routes";
import { TrialSidebarPill } from "@/components/TrialBanner";
import {
  ALL_NAV_GROUPS,
  getGroupForRoute,
  groupIsActive,
  itemIsActive,
  splitNavItems,
  type NavGroup,
  type NavSubItem,
} from "@/components/layout/nav-config";
import { useNavGroups } from "@/components/layout/useNavGroups";
import { useEdgeFadeY } from "@/components/ui/use-scroll-fade";

// ─── Types ───────────────────────────────────────────────────────────────────

interface ClientPortalItem {
  titleKey: string;
  icon: LucideIcon;
  url: string;
}

// ─── Nav data ────────────────────────────────────────────────────────────────

// Client portal flat items (no collapsible — spec: "don't change this")
const CLIENT_PORTAL_DOCUMENT_ITEMS: ClientPortalItem[] = [
  { titleKey: "documentVault", icon: FolderArchive, url: "/document-vault" },
];

const CLIENT_PORTAL_COMPLIANCE_ITEMS: ClientPortalItem[] = [
  { titleKey: "vatFiling", icon: ClipboardList, url: "/vat-filing" },
  { titleKey: "corporateTax", icon: FileStack, url: "/corporate-tax" },
  { titleKey: "complianceCalendar", icon: CalendarDays, url: "/compliance-calendar" },
  { titleKey: "taxReturnArchive", icon: FileStack, url: "/tax-return-archive" },
  // The task centre became the calendar's List view (WP-D); /task-center only redirects.
  { titleKey: "taskCenter", icon: ListTodo, url: "/compliance-calendar?view=list" },
];

// ─── Helpers ─────────────────────────────────────────────────────────────────

const SIDEBAR_LS_KEY = "sidebar-expanded-group";

/** Per user and group: whether the "More" disclosure of specialist items is open ("1") or shut ("0"). */
function sidebarMoreKey(userId: string | undefined, groupKey: string): string {
  return `sidebar-more:${userId ?? "anon"}:${groupKey}`;
}

function readMoreState(key: string): boolean | null {
  try {
    const v = localStorage.getItem(key);
    return v === "1" ? true : v === "0" ? false : null;
  } catch {
    return null;
  }
}

/**
 * Per-group "More" disclosure for specialist items (audit shell-navigation-02). Collapsed by
 * default; open when the current route is one of its items or the user is an accountant / firm
 * member (defaultOpen); the user's own choice is remembered in localStorage.
 */
function SpecialistMore({
  storageKey,
  groupKey,
  defaultOpen,
  routeInside,
  moreLabel,
  fewerLabel,
  children,
}: {
  storageKey: string;
  groupKey: string;
  defaultOpen: boolean;
  routeInside: boolean;
  moreLabel: string;
  fewerLabel: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState<boolean>(
    () => routeInside || (readMoreState(storageKey) ?? defaultOpen)
  );
  useEffect(() => {
    // Navigating to a specialist page opens its group's disclosure (not remembered).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (routeInside) setOpen(true);
  }, [routeInside]);
  const toggle = () => {
    const next = !open;
    setOpen(next);
    try {
      localStorage.setItem(storageKey, next ? "1" : "0");
    } catch {
      /* ignore */
    }
  };
  return (
    <>
      <SidebarMenuSubItem>
        <SidebarMenuSubButton
          asChild
          className="w-full justify-start text-start text-sidebar-muted"
          data-testid={`more-${groupKey}`}
        >
          <button type="button" onClick={toggle} aria-expanded={open}>
            <span className="min-w-0 flex-1 truncate">{open ? fewerLabel : moreLabel}</span>
            <ChevronDown
              className={cn(
                "ms-auto h-3.5 w-3.5 transition-transform duration-150",
                open && "rotate-180"
              )}
              aria-hidden
            />
          </button>
        </SidebarMenuSubButton>
      </SidebarMenuSubItem>
      {open ? children : null}
    </>
  );
}

// ─── Component ───────────────────────────────────────────────────────────────

export function AppSidebar() {
  const [location, setLocation] = useLocation();
  const { setOpenMobile } = useSidebar();
  const { t, locale } = useTranslation();
  // WQ7: modules outside the plan stay in the menu (never hidden) with a lock.
  const { enforcement, canWrite, isReadOnly } = useSubscription();
  const lockedRoute = (url: string) => {
    if (!enforcement) return false;
    const feature = featureForRoute(url);
    return feature ? isReadOnly || !canWrite(feature) : false;
  };
  const { setLocale } = useI18n();
  const { isRTL } = useRTL();
  const { data: currentUser } = useCurrentUser();

  const userType = currentUser?.userType || "customer";
  // Accountants and firm members work in the specialist screens daily, so "More" opens for them.
  // Uses signals the shell already has (user record, cached company access); no new request.
  const { role: companyRole } = useCompanyPermission();
  const specialistOpenByDefault = Boolean(currentUser?.firmRole) || companyRole === "accountant";

  const { allGroups } = useNavGroups();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const scrollFade = useEdgeFadeY(scrollRef, 16);

  // Initialize expanded group: active route's group takes precedence, then localStorage
  const [expandedGroup, setExpandedGroup] = useState<string | null>(() => {
    const fromRoute = getGroupForRoute(location, ALL_NAV_GROUPS);
    if (fromRoute) return fromRoute;
    try {
      return localStorage.getItem(SIDEBAR_LS_KEY);
    } catch {
      return null;
    }
  });

  // Auto-expand the group that owns the current route when navigating
  useEffect(() => {
    const group = getGroupForRoute(location, allGroups);
    if (group) {
      // Syncs the open group with the router location (an external system).
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setExpandedGroup((current) => (current === group ? current : group));
      try {
        localStorage.setItem(SIDEBAR_LS_KEY, group);
      } catch {
        /* ignore */
      }
    }
  }, [location, allGroups]);

  const toggleGroup = (key: string) => {
    setExpandedGroup((prev) => {
      const next = prev === key ? null : key;
      try {
        if (next) localStorage.setItem(SIDEBAR_LS_KEY, next);
        else localStorage.removeItem(SIDEBAR_LS_KEY);
      } catch {
        /* ignore */
      }
      return next;
    });
  };

  const toggleLanguage = () => {
    setLocale(locale === "en" ? "ar" : "en");
  };

  const closeMobileNav = () => setOpenMobile(false);

  // ── Renderers ──────────────────────────────────────────────────────────────

  const renderNavItem = (group: NavGroup) => (item: NavSubItem) => {
    const isActive = itemIsActive(location, item);
    const label = item.title ?? (t as Record<string, string>)[item.titleKey] ?? item.titleKey;
    const description = group.key === "reports" ? undefined : item.description;
    return (
      <SidebarMenuSubItem key={item.key ?? item.testId ?? item.url}>
        <SidebarMenuSubButton
          asChild
          isActive={isActive}
          className={cn(
            "w-full justify-start text-start",
            description ? "h-auto min-h-12 py-2" : undefined
          )}
          data-testid={`link-${item.testId ?? item.titleKey}`}
        >
          <Link
            href={item.url}
            title={label}
            aria-current={isActive ? "page" : undefined}
            onClick={closeMobileNav}
          >
            <span className="min-w-0 flex-1 overflow-hidden">
              <span className="block truncate">{label}</span>
              {description ? (
                <span className="block truncate text-caption font-normal text-sidebar-muted">
                  {description}
                </span>
              ) : null}
            </span>
            {lockedRoute(item.url) ? (
              <span
                className="shrink-0 text-sidebar-muted"
                data-testid={`nav-lock-${item.testId ?? item.titleKey}`}
              >
                <Lock className="h-3.5 w-3.5" aria-hidden />
                <span className="sr-only">{t["components.planLockedNavLabel"]}</span>
              </span>
            ) : null}
          </Link>
        </SidebarMenuSubButton>
      </SidebarMenuSubItem>
    );
  };

  const renderNavGroup = (group: NavGroup) => {
    const Icon = group.icon;
    const isExpanded = expandedGroup === group.key;
    const hasActive = groupIsActive(location, group);
    const groupTitle = (t as Record<string, string>)[group.titleKey] ?? group.titleKey;

    const groupUrl = group.url;
    const { core, specialist } = splitNavItems(group.items);

    if (groupUrl) {
      return (
        <SidebarMenuItem key={group.key}>
          <SidebarMenuButton
            isActive={hasActive}
            aria-current={hasActive ? "page" : undefined}
            onClick={() => {
              closeMobileNav();
              setLocation(groupUrl);
            }}
            data-testid={`group-${group.key}`}
          >
            <Icon className="w-4 h-4" />
            <span className="min-w-0 truncate" title={groupTitle}>
              {groupTitle}
            </span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      );
    }

    return (
      <SidebarMenuItem key={group.key}>
        <SidebarMenuButton
          onClick={() => toggleGroup(group.key)}
          aria-expanded={isExpanded}
          className={cn(
            hasActive && "font-medium text-sidebar-accent-foreground [&>svg]:text-sidebar-primary"
          )}
          data-testid={`group-${group.key}`}
        >
          <Icon className="w-4 h-4" />
          {/* Group labels never wrap (spec 3.5): one line, truncated with a tooltip. */}
          <span className="min-w-0 truncate" title={groupTitle}>
            {groupTitle}
          </span>
          <div
            className={cn("ms-auto transition-transform duration-150", isExpanded && "rotate-180")}
          >
            <ChevronDown className="w-3.5 h-3.5 text-sidebar-muted" />
          </div>
        </SidebarMenuButton>

        {isExpanded && (
          <div className="shell-group-open">
            <div>
              <SidebarMenuSub
                className={cn(
                  group.key === "reports" &&
                    "max-h-[min(34rem,calc(100vh-18rem))] overflow-y-auto pe-1"
                )}
              >
                {core.map(renderNavItem(group))}
                {specialist.length > 0 ? (
                  <SpecialistMore
                    storageKey={sidebarMoreKey(currentUser?.id, group.key)}
                    groupKey={group.key}
                    defaultOpen={specialistOpenByDefault}
                    routeInside={specialist.some((item) => itemIsActive(location, item))}
                    moreLabel={t["shell.nav.more"]}
                    fewerLabel={t["shell.nav.fewer"]}
                  >
                    {specialist.map(renderNavItem(group))}
                  </SpecialistMore>
                ) : null}
              </SidebarMenuSub>
            </div>
          </div>
        )}
      </SidebarMenuItem>
    );
  };

  const renderClientPortalItem = (item: ClientPortalItem) => {
    const Icon = item.icon;
    const isActive = location === item.url;
    const label = (t as Record<string, string>)[item.titleKey] ?? item.titleKey;
    return (
      <SidebarMenuItem key={item.url}>
        <SidebarMenuButton isActive={isActive} asChild data-testid={`link-${item.titleKey}`}>
          <Link
            href={item.url}
            aria-current={isActive ? "page" : undefined}
            onClick={closeMobileNav}
          >
            <Icon className="w-4 h-4" aria-hidden />
            <span title={label}>{label}</span>
          </Link>
        </SidebarMenuButton>
      </SidebarMenuItem>
    );
  };

  // ── Render ─────────────────────────────────────────────────────────────────

  return (
    <Sidebar side={isRTL ? "right" : "left"}>
      <div className="shell-slide-in">
        {/* Spec 3.5: logo + wordmark only (no tagline); the company switcher sits directly
            under it for every user type. */}
        <SidebarHeader className="space-y-3 px-4 pb-3 pt-4 lg:space-y-5 lg:pb-4 lg:pt-6">
          <div className="flex items-center gap-3 px-1">
            <BrandMark size="md" />
            <ProductWordmark
              className="font-medium text-[17px] tracking-tight text-sidebar-accent-foreground leading-tight"
              accentClassName="text-sidebar-primary"
            />
          </div>
          <CompanySwitcher />
        </SidebarHeader>
      </div>

      <SidebarContent
        ref={scrollRef}
        role="navigation"
        aria-label={t["components.sidebarTitle"]}
        className="overscroll-contain px-2.5"
        style={scrollFade}
      >
        {/* ── Client portal — simplified flat view ── */}
        {userType === "client" && (
          <>
            <div className="px-3 pb-2 pt-4 text-caption font-medium text-sidebar-muted">
              {t["shell.sidebarWorkspace"]}
            </div>
            <SidebarMenu className="px-1.5">
              <SidebarMenuItem>
                <SidebarMenuButton
                  isActive={location === "/dashboard"}
                  asChild
                  data-testid="link-dashboard"
                >
                  <Link
                    href="/dashboard"
                    aria-current={location === "/dashboard" ? "page" : undefined}
                    onClick={closeMobileNav}
                  >
                    <LayoutDashboard className="w-4 h-4" aria-hidden />
                    <span>{t.dashboard}</span>
                  </Link>
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>

            <div className="px-3 pb-2 pt-4 text-caption font-medium text-sidebar-muted">
              {t["shell.sidebarDocuments"]}
            </div>
            <SidebarMenu className="px-1.5">
              {CLIENT_PORTAL_DOCUMENT_ITEMS.map(renderClientPortalItem)}
            </SidebarMenu>

            <div className="px-3 pb-2 pt-4 text-caption font-medium text-sidebar-muted">
              {t.compliance ?? "Compliance"}
            </div>
            <SidebarMenu className="px-1.5">
              {CLIENT_PORTAL_COMPLIANCE_ITEMS.map(renderClientPortalItem)}
            </SidebarMenu>

            <div className="px-3 pb-2 pt-4 text-caption font-medium text-sidebar-muted">
              {t["shell.sidebarInsights"]}
            </div>
            <SidebarMenu className="px-1.5">
              <SidebarMenuItem>
                <SidebarMenuButton
                  isActive={location === "/reports"}
                  asChild
                  data-testid="link-reports"
                >
                  <Link
                    href="/reports"
                    aria-current={location === "/reports" ? "page" : undefined}
                    onClick={closeMobileNav}
                  >
                    <BarChart3 className="w-4 h-4" aria-hidden />
                    <span>{t.reports}</span>
                  </Link>
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          </>
        )}

        {/* ── Customer / admin — 7 collapsible accordion groups ──
            Default for every non-portal account type: an unknown or mistyped
            userType must never strand the owner with an empty sidebar. */}
        {userType !== "client" && (
          <>
            <SidebarMenu className="px-1.5 pt-4">
              <SidebarMenuItem>
                <SidebarMenuButton
                  isActive={location === "/dashboard"}
                  asChild
                  data-testid="link-dashboard"
                >
                  <Link
                    href="/dashboard"
                    aria-current={location === "/dashboard" ? "page" : undefined}
                    onClick={closeMobileNav}
                  >
                    <LayoutDashboard className="w-4 h-4" aria-hidden />
                    <span>{t.dashboard}</span>
                  </Link>
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>

            <SidebarMenu className="gap-1.5 px-1.5 pb-6 pt-1.5">
              {allGroups.map(renderNavGroup)}
            </SidebarMenu>
          </>
        )}
      </SidebarContent>

      <SidebarFooter className="space-y-1 border-t border-sidebar-border px-3.5 py-2 lg:py-4">
        {userType !== "client" ? <TrialSidebarPill onNavigate={closeMobileNav} /> : null}
        <button
          type="button"
          onClick={toggleLanguage}
          data-testid="button-language-toggle"
          className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm text-sidebar-foreground hover:text-sidebar-accent-foreground hover:bg-sidebar-accent/70 transition-colors duration-base"
        >
          <Languages className="w-4 h-4 text-sidebar-muted" />
          <span className="text-[13.5px]" lang={locale === "en" ? "ar" : "en"}>
            {locale === "en" ? "العربية" : "English"}
          </span>
          <span className="ms-auto kbd">{locale === "en" ? "AR" : "EN"}</span>
        </button>
      </SidebarFooter>
    </Sidebar>
  );
}
