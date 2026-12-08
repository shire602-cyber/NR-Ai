/**
 * T-737: recordPaymentFailure is idempotent per Stripe invoice attempt. A redispatch of the same
 * attempt (lease takeover after a crash, T-653) must not advance dunning_stage a second time; a
 * later attempt advances it, capped at 3.
 */
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || "sk_test_harness_dummy_key";

import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

async function setup() {
  const t = await h.createTenant();
  const customer = `cus_${randomUUID().replace(/-/g, "")}`;
  await h.sql(
    `UPDATE subscriptions SET stripe_customer_id = $2, dunning_stage = 0 WHERE company_id = $1`,
    [t.company.id, customer]
  );
  const stage = async () =>
    Number(
      (
        await h.sql(`SELECT dunning_stage FROM subscriptions WHERE company_id = $1`, [t.company.id])
      )[0].dunning_stage
    );
  return { customer, stage };
}

it("T-737: replaying the same attempt keeps the stage; the next attempt advances; capped at 3", async () => {
  const { recordPaymentFailure } = await import("../../server/services/stripe.service");
  const { customer, stage } = await setup();
  const invoice = (attemptCount: number) => ({ id: "in_t737", customer, attemptCount });

  await recordPaymentFailure(invoice(1));
  expect(await stage()).toBe(1);
  await recordPaymentFailure(invoice(1));
  await recordPaymentFailure(invoice(1));
  expect(await stage()).toBe(1);

  await recordPaymentFailure(invoice(2));
  expect(await stage()).toBe(2);
  await recordPaymentFailure(invoice(2));
  expect(await stage()).toBe(2);

  await recordPaymentFailure(invoice(3));
  expect(await stage()).toBe(3);
  await recordPaymentFailure(invoice(7));
  expect(await stage()).toBe(3);

  // The subscription stays past_due.
  const [sub] = await h.sql(`SELECT status FROM subscriptions WHERE stripe_customer_id = $1`, [
    customer,
  ]);
  expect(sub.status).toBe("past_due");
});

it("T-737: a late replay of an earlier attempt never lowers the stage", async () => {
  const { recordPaymentFailure } = await import("../../server/services/stripe.service");
  const { customer, stage } = await setup();
  await recordPaymentFailure({ id: "in_t737b", customer, attemptCount: 2 });
  expect(await stage()).toBe(2);
  await recordPaymentFailure({ id: "in_t737b", customer, attemptCount: 1 });
  expect(await stage()).toBe(2);
});
