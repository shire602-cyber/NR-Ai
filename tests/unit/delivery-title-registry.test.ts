import { describe, expect, it } from "vitest";
import {
  deliverySubscriptionIdForTitle,
  STATIC_DELIVERY_SUBSCRIPTIONS,
} from "../../client/src/lib/deliveryTitleRegistry";
import { reportDeliverySubscriptions } from "../../client/src/lib/reportCatalog";

describe("delivery title registry", () => {
  it("static table matches the report catalog subscriptions", () => {
    expect(STATIC_DELIVERY_SUBSCRIPTIONS.map(({ id, title }) => ({ id, title }))).toEqual(
      reportDeliverySubscriptions.map(({ id, title }) => ({ id, title }))
    );
  });

  it("resolves a title without loading the catalog and ignores unknown titles", () => {
    expect(deliverySubscriptionIdForTitle("Owner tax deadline delivery")).toBe(
      "owner-tax-deadline-delivery"
    );
    expect(deliverySubscriptionIdForTitle("Something else")).toBeUndefined();
  });
});
