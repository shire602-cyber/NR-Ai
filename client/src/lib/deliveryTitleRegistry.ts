// i18n-ignore-file: lookup keys matching the English catalog titles of report delivery subscriptions, not displayed copy.
/**
 * Report delivery subscription titles, for notification display.
 *
 * The shell (notification bell) must not import the 34 KB report catalog just to localise the
 * title of a report-delivery notification: loading it whenever the signed-in user happened to
 * have such a notification broke the "Firm first load" budget intermittently (T-128). The
 * id/title pairs live here as a small static list; `tests/unit/T-128-delivery-title-registry.test.ts`
 * pins it against `reportDeliverySubscriptions` in the catalog.
 */
export const DELIVERY_SUBSCRIPTION_TITLES: readonly { id: string; title: string }[] = [
  { id: "owner-weekly-executive-delivery", title: "Owner weekly executive delivery" },
  { id: "owner-tax-deadline-delivery", title: "Owner tax deadline delivery" },
  { id: "freelancer-client-chase-delivery", title: "Freelancer client chase delivery" },
  { id: "freelancer-monthly-close-delivery", title: "Freelancer monthly close delivery" },
  { id: "accountant-close-workpaper-delivery", title: "Accountant close workpaper delivery" },
  { id: "accountant-advisory-pack-delivery", title: "Accountant advisory pack delivery" },
];

const byTitle = new Map(DELIVERY_SUBSCRIPTION_TITLES.map((s) => [s.title, s.id]));

/** Subscription id for an English catalog title, or undefined when it is not a catalog title. */
export function deliverySubscriptionIdForTitle(title: string): string | undefined {
  return byTitle.get(title);
}
