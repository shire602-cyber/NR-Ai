import { MARKETING_BRAND } from "@shared/marketing-brand";
import { Link } from "wouter";
import {
  Building2,
  Check,
  Languages,
  LifeBuoy,
  LogOut,
  MessageSquare,
  MessageSquareText,
  Store,
  User,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useTranslation } from "@/lib/i18n";
import { useSessionActions } from "@/hooks/useSessionActions";
import { useCurrentUser } from "@/hooks/useCurrentUser";
import { useMotionPreference } from "@/lib/motion/preference";

/** Support mailbox published on the Help centre (client/src/pages/HelpCenter.tsx). */
// eslint-disable-next-line react-refresh/only-export-components
export const SUPPORT_EMAIL = MARKETING_BRAND.supportEmail;

/**
 * Top-bar avatar menu (R3, CTO 23): the profile entry plus a persistent way to reach help
 * and a person — the Help centre and "Talk to an accountant" (the firm behind Ticked,
 * see /services) — from every authenticated screen.
 */
export function AccountMenu() {
  const { t } = useTranslation();
  const tt = t as Record<string, string>;
  const { signOut, toggleLanguage, locale } = useSessionActions();
  // STEP5: a login that accepted a supplier's invitation can open that supplier's portal.
  const { data: me } = useCurrentUser();
  const hasPortals = Number(me?.portalAccounts) > 0;
  const motion = useMotionPreference();
  const motionOff = motion.paused || motion.systemReduced;
  return (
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
        <DropdownMenuItem asChild>
          <Link href="/settings/company" data-testid="menu-account-profile">
            <Building2 aria-hidden />
            {tt["shell.accountCompanyProfile"]}
          </Link>
        </DropdownMenuItem>
        {hasPortals && (
          <DropdownMenuItem asChild>
            <Link href="/client-portal/dashboard" data-testid="menu-account-portals">
              <Store aria-hidden />
              {tt["portal.account.suppliers"]}
            </Link>
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="text-caption font-medium text-muted-foreground">
          {tt["shell.accountHelpHeading"]}
        </DropdownMenuLabel>
        <DropdownMenuItem asChild>
          <Link href="/help" data-testid="menu-account-help">
            <LifeBuoy aria-hidden />
            {tt["shell.accountHelpCentre"]}
          </Link>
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
        <DropdownMenuItem onSelect={toggleLanguage} data-testid="menu-account-language">
          <Languages aria-hidden />
          <span lang={locale === "en" ? "ar" : "en"}>
            {locale === "en" ? "العربية" : "English"}
          </span>
        </DropdownMenuItem>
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
          <Check aria-hidden className={motionOff ? undefined : "invisible"} />
          {tt["shell.motionPause"]}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void signOut()} data-testid="menu-account-logout">
          <LogOut aria-hidden className="rtl:-scale-x-100" />
          {t.logout}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
