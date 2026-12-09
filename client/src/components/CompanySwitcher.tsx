import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocation } from "wouter";
import type { Company } from "@shared/schema";
import { Briefcase, Check, ChevronsUpDown } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { useDefaultCompany } from "@/hooks/useDefaultCompany";
import { switchActiveCompany } from "@/lib/activeCompany";
import { useToast } from "@/hooks/use-toast";
import { useActiveCompany } from "@/components/ActiveCompanyProvider";
import { useCurrentUser } from "@/hooks/useCurrentUser";
import { canAccessNraCenter } from "@shared/access";
import { useTranslation } from "@/lib/i18n";
import { matchesSearchText } from "@shared/arabic-text";

/** Above this many companies the switcher gets a type-ahead and a link to the full client list. */
const SWITCHER_SEARCH_THRESHOLD = 8;

/**
 * Switch which company the rest of the UI is scoped to. With 0 or 1 companies, or inside a firm
 * client file (where FirmContextBanner's "Back to firm" is the only exit), it is the company
 * name as static text. "New company" lives in the account menu.
 *
 * Switching invalidates the entire query cache via `switchActiveCompany`
 * so previously-loaded panels (invoices, receipts, dashboards) re-fetch
 * for the new tenant instead of showing stale data.
 */
export function CompanySwitcher({
  variant = "sidebar",
}: {
  /** sidebar: full-width outline button. compact: the mobile top-bar company name button. */
  variant?: "sidebar" | "compact";
} = {}) {
  const { toast } = useToast();
  const { t } = useTranslation();
  const [, navigate] = useLocation();
  const { company: active } = useDefaultCompany();
  const { isFirmContext } = useActiveCompany();
  const { data: currentUser } = useCurrentUser();
  const { data: companies } = useQuery<Company[]>({
    queryKey: ["/api/companies"],
  });

  const canReturnToFirm = canAccessNraCenter(currentUser);
  const [query, setQuery] = useState("");

  // A dropdown only when there is something to switch between. Inside a firm client file the
  // banner's "Back to firm" is the one exit, so the name stays static there.
  const canSwitch = Boolean(active && companies && companies.length > 1 && !isFirmContext);
  if (!active || !companies) return null;
  if (!canSwitch) {
    // Nothing to switch between: both the compact top bar and the sidebar still show which
    // company this is (spec 3.5: the same name sits under the logo for every user type).
    return variant === "compact" ? (
      <span
        className="block min-w-0 truncate text-sm font-semibold text-foreground"
        dir="auto"
        translate="no"
        title={active.name}
        data-testid="text-active-company"
      >
        {active.name}
      </span>
    ) : (
      <div
        className="flex h-10 w-full min-w-0 items-center gap-2 rounded-md border border-border bg-card px-2 text-small font-medium text-foreground"
        title={active.name}
        data-testid="text-active-company-sidebar"
      >
        <span
          aria-hidden
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-secondary text-caption font-semibold text-secondary-foreground"
        >
          {active.name.trim().charAt(0).toUpperCase()}
        </span>
        <span className="truncate" dir="auto" translate="no">
          {active.name}
        </span>
      </div>
    );
  }

  const handleSelect = async (companyId: string) => {
    if (companyId === active.id) return;
    try {
      await switchActiveCompany(companyId);
      const next = companies.find((c) => c.id === companyId);
      toast({
        title: t["components.switcherSwitchedTitle"],
        description: next
          ? t["components.switcherNowViewing"].replace("{name}", next.name)
          : t["components.switcherUpdated"],
      });
    } catch {
      toast({
        variant: "destructive",
        title: t["components.switcherFailedTitle"],
        description: t["components.switcherTryAgain"],
      });
    }
  };

  const visibleCompanies = companies.filter((c) => matchesSearchText(query, c.name));

  const compact = variant === "compact";
  const trigger = compact ? (
    <Button
      variant="ghost"
      size="sm"
      className="h-9 w-full min-w-0 max-w-full justify-start gap-1 overflow-hidden px-1.5 text-sm font-semibold text-foreground"
      aria-label={`${t["components.switcherSwitchCompany"]}: ${active.name}`}
      title={active.name}
      data-testid="button-company-switcher-compact"
    >
      <span className="min-w-0 truncate text-start" dir="auto" translate="no">
        {active.name}
      </span>
      <ChevronsUpDown className="!size-3.5 shrink-0 text-muted-foreground" aria-hidden />
    </Button>
  ) : (
    <Button
      variant="outline"
      size="sm"
      className="h-10 w-full justify-between gap-2 px-2 text-small font-medium"
      aria-label={`${t["components.switcherSwitchCompany"]}: ${active.name}`}
      data-testid="button-company-switcher"
    >
      <span className="flex min-w-0 items-center gap-2">
        {/* Initial is drawn by CSS: text inside the button must match its accessible name
            (axe label-content-name-mismatch), and a stray letter in the DOM would not. */}
        <span
          aria-hidden
          data-initial={active.name.trim().charAt(0).toUpperCase()}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-secondary text-caption font-semibold text-secondary-foreground before:content-[attr(data-initial)]"
        />
        <span className="truncate" dir="auto" translate="no">
          {active.name}
        </span>
      </span>
      <ChevronsUpDown className="!size-3.5 shrink-0 text-muted-foreground" aria-hidden />
    </Button>
  );

  return (
    <>
      <DropdownMenu>
        {compact ? (
          <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
        ) : (
          // The sidebar truncates long names, so the full name is one hover away (CTO 12).
          <Tooltip>
            <TooltipTrigger asChild>
              <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
            </TooltipTrigger>
            <TooltipContent side="bottom" align="start">
              <span dir="auto" translate="no">
                {active.name}
              </span>
            </TooltipContent>
          </Tooltip>
        )}
        <DropdownMenuContent
          align="start"
          className={cn(
            "min-w-64",
            compact ? "max-w-[calc(100vw-2rem)]" : "w-[var(--radix-dropdown-menu-trigger-width)]"
          )}
        >
          <DropdownMenuLabel>{t["components.switcherSwitchCompany"]}</DropdownMenuLabel>
          {companies.length > SWITCHER_SEARCH_THRESHOLD && (
            <div className="px-2 pb-2">
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                // Keep typing in the box: the menu would otherwise treat letters as typeahead.
                onKeyDown={(e) => e.stopPropagation()}
                placeholder={t["firm.switcherSearch"]}
                aria-label={t["firm.switcherSearch"]}
                data-testid="company-switcher-search"
                className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm max-md:h-11"
              />
            </div>
          )}
          <DropdownMenuSeparator />
          {visibleCompanies.length === 0 && (
            <p className="px-2 py-3 text-center text-sm text-muted-foreground">
              {t["firm.switcherNoMatch"]}
            </p>
          )}
          {visibleCompanies.map((c) => (
            <DropdownMenuItem
              key={c.id}
              onSelect={() => void handleSelect(c.id)}
              className="flex items-center justify-between gap-2"
              data-testid={`company-switcher-item-${c.id}`}
            >
              <span className="truncate" dir="auto" translate="no">
                {c.name}
              </span>
              {c.id === active.id && <Check className="w-3.5 h-3.5 text-primary" />}
            </DropdownMenuItem>
          ))}
          {canReturnToFirm && companies.length > SWITCHER_SEARCH_THRESHOLD && (
            <DropdownMenuItem
              onSelect={() => navigate("/firm/clients")}
              className="flex items-center gap-2"
              data-testid="company-switcher-all-clients"
            >
              <Briefcase className="w-3.5 h-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <span>{t["firm.switcherAllClients"]}</span>
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}
