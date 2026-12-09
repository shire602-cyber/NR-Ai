import * as React from "react";
import { Link, useLocation } from "wouter";

import { useActiveIntoView, useEdgeFade } from "@/components/ui/use-scroll-fade";
import { useSubscription } from "@/hooks/useSubscription";
import { useTranslation } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import {
  SETTINGS_NAV,
  SETTINGS_NAV_GROUPS,
  filterSettingsNavByPlan,
  isSettingsNavActive,
  type SettingsNavItem,
} from "@/components/layout/settings-nav";

export interface SettingsLayoutProps {
  children: React.ReactNode;
  /** Hide sections that do not apply (e.g. `["firm"]` when no firm is linked). */
  hide?: string[];
  /** Replace the default sections. */
  items?: SettingsNavItem[];
  className?: string;
}

/**
 * SettingsLayout (spec 3.15) — left sub-nav (200 px) + a content column max 760. Below 1024 px
 * the sub-nav becomes a horizontal, scrollable link strip with an edge fade. Each settings page
 * renders its own PageHeader and SectionCards inside `children`.
 */
export function SettingsLayout({ children, hide, items, className }: SettingsLayoutProps) {
  const { t } = useTranslation();
  const [location] = useLocation();
  const { canWrite } = useSubscription();
  const strip = React.useRef<HTMLDivElement | null>(null);
  const fade = useEdgeFade(strip);
  useActiveIntoView(strip);
  const nav = filterSettingsNavByPlan(items ?? SETTINGS_NAV, canWrite).filter(
    (i) => !hide?.includes(i.key)
  );
  const label = (k: string) => (t as Record<string, string>)[k] ?? k;

  const renderItem = (item: SettingsNavItem) => {
    const active = isSettingsNavActive(location, item);
    return (
      <Link
        key={item.key}
        href={item.href}
        aria-current={active ? "page" : undefined}
        data-testid={item.testId ?? `settings-nav-${item.key}`}
        className={cn(
          "relative flex min-h-11 lg:min-h-10 shrink-0 items-center whitespace-nowrap rounded-lg px-3.5 text-small font-medium transition-colors duration-base focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          active
            ? "bg-primary/10 text-foreground lg:before:absolute lg:before:inset-y-2.5 lg:before:start-0 lg:before:w-0.5 lg:before:rounded-full lg:before:bg-primary"
            : "text-muted-foreground hover:bg-secondary hover:text-foreground"
        )}
      >
        {label(item.labelKey)}
      </Link>
    );
  };

  return (
    <div
      className={cn("lg:grid lg:grid-cols-[232px_minmax(0,1fr)] lg:gap-14", className)}
      data-testid="settings-layout"
    >
      <nav aria-label={t["components.ui.settingsNav.label"]} className="mb-8 lg:mb-0">
        <div
          ref={strip}
          className="scroll-fade-x -mx-4 flex gap-1.5 overflow-x-auto px-4 lg:sticky lg:top-8 lg:mx-0 lg:flex-col lg:overflow-visible lg:rounded-2xl lg:border lg:border-card-border lg:bg-card/70 lg:p-2.5 lg:shadow-card-soft"
          style={fade}
        >
          {SETTINGS_NAV_GROUPS.map((g) => {
            const groupItems = nav.filter((i) => i.group === g.id);
            if (groupItems.length === 0) return null;
            return (
              <div
                key={g.id}
                role="group"
                aria-labelledby={`settings-nav-group-${g.id}`}
                data-testid={`settings-nav-group-${g.id}`}
                className="flex shrink-0 gap-1.5 lg:flex-col lg:gap-1"
              >
                <span
                  id={`settings-nav-group-${g.id}`}
                  className="flex shrink-0 items-center whitespace-nowrap px-3.5 text-caption font-semibold uppercase tracking-wide text-muted-foreground/80 lg:mt-2 lg:min-h-7 lg:first:mt-0"
                >
                  {label(g.labelKey)}
                </span>
                {groupItems.map(renderItem)}
              </div>
            );
          })}
          {nav.filter((i) => !i.group).map(renderItem)}
        </div>
      </nav>
      <div className="min-w-0 max-w-narrow">{children}</div>
    </div>
  );
}
