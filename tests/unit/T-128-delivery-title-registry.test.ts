import { describe, expect, it } from "vitest";
import { localizeDeliverySubscriptionTitle } from "@/lib/notification-display";

// T-128: the shell (notification bell) must localise a report-delivery title on the first call,
// without lazily importing the report catalog chunk. That import broke the "Firm first load" e2e
// check whenever the shared e2e database held a report-delivery notification.
describe("T-128 delivery title registry", () => {
  it("localises a catalog delivery title synchronously on the first call", () => {
    const t = { "reportCatalog.delivery.owner-tax-deadline-delivery.title": "ARABIC TITLE" };
    expect(localizeDeliverySubscriptionTitle("Owner tax deadline delivery", t)).toBe(
      "ARABIC TITLE"
    );
  });

  it("matches every subscription in the report catalog", async () => {
    const { reportDeliverySubscriptions } = await import("@/lib/reportCatalog");
    const { DELIVERY_SUBSCRIPTION_TITLES } = await import("@/lib/deliveryTitleRegistry");
    expect(DELIVERY_SUBSCRIPTION_TITLES).toEqual(
      reportDeliverySubscriptions.map((s) => ({ id: s.id, title: s.title }))
    );
  });
});
