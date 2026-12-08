import type { PortalInviteLanguage } from "@shared/validators/portal-invitations";

/** The contact's language preference, else both languages (the customer's language is unknown). */
export function defaultInviteLanguage(pref: string | null | undefined): PortalInviteLanguage {
  return pref === "ar" ? "ar" : pref === "en" ? "en" : "bilingual";
}

export const portalSummaryKey = (companyId: string) =>
  [`/api/companies/${companyId}/portal-access/summary`] as const;

export const portalAccessKey = (companyId: string, contactId: string) =>
  [`/api/companies/${companyId}/customer-contacts/${contactId}/portal-access`] as const;

/**
 * The customers a bulk portal invite may reach: customers that are ticked AND currently visible
 * (in `visibleIds`, i.e. not hidden by the search filter). Hidden ticked rows are never invited.
 */
export function bulkInviteTargets<T extends { id: string; isCustomer?: boolean | null }>(
  contacts: readonly T[],
  visibleIds: readonly string[],
  selected: ReadonlySet<string>
): T[] {
  const visible = new Set(visibleIds);
  return contacts.filter((c) => c.isCustomer !== false && visible.has(c.id) && selected.has(c.id));
}
