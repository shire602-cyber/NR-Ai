/**
 * T-405: GET /billing/subscription stays open to every company role but returns an explicit
 * projection, never the raw subscriptions row. A viewer must not receive Stripe ids.
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

describe("T-405 billing subscription projection", () => {
  it("a viewer gets the plan fields but no Stripe ids", async () => {
    const owner = await h.createTenant({ name: "T405-Owner" });
    const viewer = await h.createTenant({ name: "T405-Viewer" });
    await h.sql(`INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'viewer')`, [
      owner.company.id,
      viewer.user.id,
    ]);
    await h.sql(
      `UPDATE subscriptions SET stripe_customer_id = 'cus_t405_secret', stripe_subscription_id = 'sub_t405_secret' WHERE company_id = $1`,
      [owner.company.id]
    );
    const res = await fetch(`${h.baseUrl}/api/companies/${owner.company.id}/billing/subscription`, {
      headers: { Authorization: `Bearer ${viewer.token}` },
    });
    const text = await res.text();
    expect(res.status, text).toBe(200);
    expect(text).not.toContain("t405_secret");
    const { subscription } = JSON.parse(text);
    expect(subscription).not.toHaveProperty("stripeCustomerId");
    expect(subscription).not.toHaveProperty("stripeSubscriptionId");
    expect(subscription.planId).toBeTruthy();
    expect(subscription.hasStripeCustomer).toBe(true);
    expect(subscription.hasStripeSubscription).toBe(true);
  });
});
