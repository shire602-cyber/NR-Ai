// i18n-ignore-file: English subscription titles are match keys for stored notification titles, never shown as written (the display text comes from the reportCatalog.delivery.* catalog keys).
/**
 * Report delivery subscription titles, for notification display.
 *
 * The shell (notification bell) must not import the 170 KB report catalog just to localise the
 * title of a report-delivery notification: the firm first-load crawl fails if a firm screen
 * requests the catalog chunk. The six subscription ids and English titles are a small static
 * table here; `tests/unit/delivery-title-registry.test.ts` pins it to `reportDeliverySubscriptions`
 * in reportCatalog.ts, and the catalog still registers its own list when a report screen loads it.
 */
interface TitleEntry {
  id: string;
  title: string;
}

const STATIC_SUBSCRIPTIONS: readonly TitleEntry[] = [
  { id: "owner-weekly-executive-delivery", title: "Owner weekly executive delivery" },
  { id: "owner-tax-deadline-delivery", title: "Owner tax deadline delivery" },
  { id: "freelancer-client-chase-delivery", title: "Freelancer client chase delivery" },
  { id: "freelancer-monthly-close-delivery", title: "Freelancer monthly close delivery" },
  { id: "accountant-close-workpaper-delivery", title: "Accountant close workpaper delivery" },
  { id: "accountant-advisory-pack-delivery", title: "Accountant advisory pack delivery" },
];

/** The ids and English titles the shell can localise without the catalog (for the pinning test). */
export const STATIC_DELIVERY_SUBSCRIPTIONS = STATIC_SUBSCRIPTIONS;

let byTitle = new Map(STATIC_SUBSCRIPTIONS.map((s) => [s.title, s.id]));

export function registerDeliverySubscriptions(subscriptions: readonly TitleEntry[]): void {
  byTitle = new Map(subscriptions.map((s) => [s.title, s.id]));
}

/** Subscription id for an English catalog title, or undefined when it is not a subscription. */
export function deliverySubscriptionIdForTitle(title: string): string | undefined {
  return byTitle.get(title);
}
