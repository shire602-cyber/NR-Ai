import { useState } from "react";
import { MARKETING_BRAND } from "@shared/marketing-brand";
import { Link } from "wouter";
import {
  Check,
  Keyboard,
  LifeBuoy,
  LogOut,
  MessageSquare,
  MessageSquareText,
  Monitor,
  Moon,
  Pause,
  Play,
  Plus,
  Store,
  Sun,
  User,
} from "lucide-react";
import { OPEN_SHORTCUTS_EVENT } from "@/hooks/useKeyboardShortcuts";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useTranslation } from "@/lib/i18n";
import { useSessionActions } from "@/hooks/useSessionActions";
import { useCurrentUser } from "@/hooks/useCurrentUser";
import { useMotionPreference } from "@/lib/motion/preference";
import { useTheme, type ThemePreference } from "@/lib/theme";
import { NewCompanyDialog } from "@/components/NewCompanyDialog";
import { canCreateCompany } from "@/lib/company-create";

/** Support mailbox published on the Help centre (client/src/pages/HelpCenter.tsx). */
// eslint-disable-next-line react-refresh/only-export-components
export const SUPPORT_EMAIL = MARKETING_BRAND.supportEmail;

const THEME_OPTIONS: { value: ThemePreference; icon: typeof Sun; labelKey: string }[] = [
  { value: "light", icon: Sun, labelKey: "shell.themeLight" },
  { value: "dark", icon: Moon, labelKey: "shell.themeDark" },
  { value: "system", icon: Monitor, labelKey: "shell.themeSystem" },
];

/**
 * Top-bar avatar menu (R3, CTO 23): appearance and motion preferences, sign-out, plus a
 * persistent way to reach help and a person — the Help centre and "Talk to an accountant"
 * (the firm behind Ticked, see /services) — from every authenticated screen.
 */
export function AccountMenu() {
  const { t } = useTranslation();
  const tt = t as Record<string, string>;
  const { signOut } = useSessionActions();
  // STEP5: a login that accepted a supplier's invitation can open that supplier's portal.
  const { data: me } = useCurrentUser();
  const hasIdentity = Boolean(me?.name || me?.email);
  const hasPortals = Number(me?.portalAccounts) > 0;
  // A customer (owner) adds another company here; the plan's company cap is enforced by the
  // server and explained by the PlanLimitDialog.
  const canCreate = canCreateCompany(me);
  const [creating, setCreating] = useState(false);
  const { preference, setPreference } = useTheme();
  const motion = useMotionPreference();
  const motionOff = motion.paused || motion.systemReduced;
  const MotionIcon = motionOff ? Play : Pause;
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          {/* Spec 3.5: a 28 px avatar only (no "Profile" text); 44 px hit area on touch. */}
          <Button
            variant="ghost"
            size="icon"
            className="size-11 shrink-0 rounded-full md:ms-1 md:size-10"
            data-testid="button-profile"
            aria-label={tt["shell.accountMenu"]}
            title={tt["shell.accountMenu"]}
          >
            <span
              aria-hidden
              className="flex h-8 w-8 items-center justify-center rounded-full bg-neutral-200 text-neutral-700 shadow-[var(--control-shadow)] dark:bg-neutral-700 dark:text-neutral-100"
            >
              <User className="!size-4" />
            </span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-64" data-testid="menu-account">
          {hasIdentity && (
            <>
              <DropdownMenuLabel className="flex min-w-0 flex-col gap-0.5 py-2">
                {me?.name && (
                  <span className="truncate text-small font-medium text-foreground">{me.name}</span>
                )}
                {me?.email && (
                  <span
                    dir="ltr"
                    className="text-start text-caption font-normal text-muted-foreground [overflow-wrap:anywhere]"
                  >
                    {me.email}
                  </span>
                )}
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
            </>
          )}
          {hasPortals && (
            <>
              <DropdownMenuItem asChild>
                <Link href="/client-portal/dashboard" data-testid="menu-account-portals">
                  <Store aria-hidden />
                  {tt["portal.account.suppliers"]}
                </Link>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          )}
          {canCreate && (
            <>
              <DropdownMenuItem
                onSelect={() => setCreating(true)}
                data-testid="menu-account-new-company"
              >
                <Plus aria-hidden />
                {tt["components.newCompanyMenu"]}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          )}
          <DropdownMenuLabel className="text-caption font-medium text-muted-foreground">
            {tt["shell.accountHelpHeading"]}
          </DropdownMenuLabel>
          <DropdownMenuItem asChild>
            <Link href="/help" data-testid="menu-account-help">
              <LifeBuoy aria-hidden />
              {tt["shell.accountHelpCentre"]}
            </Link>
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => window.dispatchEvent(new Event(OPEN_SHORTCUTS_EVENT))}
            data-testid="menu-account-shortcuts"
          >
            <Keyboard aria-hidden />
            {tt["shell.accountKeyboardShortcuts"]}
          </DropdownMenuItem>
          <DropdownMenuItem asChild>
            <Link href="/feedback" data-testid="menu-account-feedback">
              <MessageSquareText aria-hidden />
              {tt["shell.accountFeedback"]}
            </Link>
          </DropdownMenuItem>
          <DropdownMenuItem asChild>
            <a
              href={`mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent("Talk to an accountant")}`}
              data-testid="menu-account-talk-to-accountant"
            >
              <MessageSquare aria-hidden />
              <span className="flex min-w-0 flex-col">
                <span>{tt["shell.accountTalkToAccountant"]}</span>
                <span
                  className="text-start text-caption text-muted-foreground [overflow-wrap:anywhere]"
                  dir="ltr"
                >
                  {SUPPORT_EMAIL}
                </span>
              </span>
            </a>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuLabel className="text-caption font-medium text-muted-foreground">
            {tt["shell.themeLabel"]}
          </DropdownMenuLabel>
          <DropdownMenuGroup aria-label={tt["shell.themeLabel"]}>
            {THEME_OPTIONS.map((option) => (
              <DropdownMenuItem
                key={option.value}
                role="menuitemradio"
                aria-checked={preference === option.value}
                onSelect={(event) => {
                  event.preventDefault();
                  setPreference(option.value);
                }}
                data-testid={`theme-option-${option.value}`}
              >
                <option.icon className="text-muted-foreground" aria-hidden />
                <span className="flex-1">{tt[option.labelKey]}</span>
                <Check
                  aria-hidden
                  className={preference === option.value ? "text-accent" : "invisible"}
                />
              </DropdownMenuItem>
            ))}
          </DropdownMenuGroup>
          <DropdownMenuItem
            role="menuitemcheckbox"
            aria-checked={motionOff}
            disabled={motion.systemReduced}
            onSelect={(event) => {
              event.preventDefault();
              motion.toggle();
            }}
            title={motion.systemReduced ? tt["shell.motionSystemReduced"] : undefined}
            data-testid="menu-account-motion"
          >
            <MotionIcon aria-hidden className="text-muted-foreground rtl:-scale-x-100" />
            <span className="flex-1">{tt["shell.motionPause"]}</span>
            <Check aria-hidden className={motionOff ? "text-accent" : "invisible"} />
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => void signOut()} data-testid="menu-account-logout">
            <LogOut aria-hidden className="rtl:-scale-x-100" />
            {t.logout}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {canCreate && <NewCompanyDialog open={creating} onOpenChange={setCreating} />}
    </>
  );
}
