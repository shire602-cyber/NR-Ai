import { useMemo } from "react";
import { shouldShowNraCenterNav } from "@shared/access";
import { routeIsDisabled, useDisabledFeatures } from "@/hooks/useDisabledFeatures";
import { useCurrentUser } from "@/hooks/useCurrentUser";
import { useActiveCompany } from "@/components/ActiveCompanyProvider";
import {
  ADMIN_GROUP,
  CUSTOMER_GROUPS,
  NRA_GROUP,
  SETTINGS_GROUP,
  type NavGroup,
} from "@/components/layout/nav-config";

function useActiveCompanySafe() {
  // The mobile nav is also rendered in isolation (tests, error shells) without the provider;
  // navigation must still render there, just without company-specific items.
  try {
    return useActiveCompany();
  } catch {
    return { isFirmContext: false, company: undefined };
  }
}

/**
 * T-320: drop nav entries (and groups left empty) whose route belongs to a feature the deployment
 * excludes. Returns the input untouched when nothing is disabled.
 */
export function hideDisabledGroups(groups: NavGroup[], disabled: readonly string[]): NavGroup[] {
  if (disabled.length === 0) return groups;
  const out: NavGroup[] = [];
  for (const g of groups) {
    if (g.url && routeIsDisabled(g.url, disabled)) continue;
    if (g.items.length === 0) {
      out.push(g);
      continue;
    }
    const items = g.items.filter((i) => !routeIsDisabled(i.url, disabled));
    if (items.length > 0) out.push(items.length === g.items.length ? g : { ...g, items });
  }
  return out;
}

/** The navigation groups the current user sees, in order (sidebar and mobile More sheet). */
export function useNavGroups() {
  const { data: currentUser } = useCurrentUser();
  const isAdmin = currentUser?.isAdmin === true;
  // `isFirmContext` is true when the user has switched INTO a firm-managed
  // client company. Firm-level tools (the NRA Center) belong at the firm level,
  // so we hide that group while a specific client file is the active workspace.
  // The user re-enters the firm via the "Firm workspace" entry in CompanySwitcher.
  const { isFirmContext } = useActiveCompanySafe();
  // Accounting-firm management is NR-internal: only NR staff and platform admins see the group.
  const showNraCenter = shouldShowNraCenterNav(currentUser, { inClientContext: isFirmContext });

  // All collapsible groups for this user (Dashboard is separate — direct link)
  const disabled = useDisabledFeatures();
  const allGroups = useMemo<NavGroup[]>(
    () =>
      hideDisabledGroups(
        [
          ...CUSTOMER_GROUPS,
          ...(showNraCenter ? [NRA_GROUP] : []),
          ...(isAdmin ? [ADMIN_GROUP] : []),
          SETTINGS_GROUP,
        ],
        disabled
      ),
    [showNraCenter, isAdmin, disabled]
  );
  return { allGroups, currentUser, userType: currentUser?.userType || "customer" };
}
