/**
 * T-653: the Stripe webhook event claim is a lease. A process killed mid-dispatch leaves a
 * 'processing' row; the redelivery takes it over once the lease is stale and dispatches exactly
 * once. A fresh claim is not dispatched (409 so Stripe retries later), a processed event is never
 * dispatched again, and a failed dispatch releases the claim so the retry is processed.
 *
 * Dispatch is observed through invoice.payment_failed, which bumps subscriptions.dunning_stage once
 * per dispatch.
 */
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || "sk_test_harness_dummy_key";

import { randomUUID } from "node:crypto";
import type Stripe from "stripe";
import { expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

const eventId = () => `evt_${randomUUID().replace(/-/g, "")}`;
const failedPayment = (id: string, customer: string) =>
  ({
    id,
    type: "invoice.payment_failed",
    data: { object: { id: `in_${id}`, customer, attempt_count: 1 } },
  }) as unknown as Stripe.Event;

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

const row = async (id: string) =>
  (
    await h.sql(
      `SELECT status, processed_at::text AS processed_at FROM stripe_events WHERE id = $1`,
      [id]
    )
  )[0];

it("T-653: a stale 'processing' claim is taken over and dispatched exactly once", async () => {
  const { handleWebhookEvent } = await import("../../server/services/stripe.service");
  const { customer, stage } = await setup();
  const id = eventId();
  // The killed process: claimed 10 minutes ago, never completed.
  await h.sql(
    `INSERT INTO stripe_events (id, type, status, processed_at)
     VALUES ($1, 'invoice.payment_failed', 'processing', now() - interval '10 minutes')`,
    [id]
  );
  await handleWebhookEvent(failedPayment(id, customer));
  expect(await stage()).toBe(1);
  expect((await row(id)).status).toBe("processed");
  // Redelivery after completion is a no-op.
  await handleWebhookEvent(failedPayment(id, customer));
  expect(await stage()).toBe(1);
});

it("T-653: a fresh 'processing' claim is not dispatched and answers 409", async () => {
  const { handleWebhookEvent } = await import("../../server/services/stripe.service");
  const { customer, stage } = await setup();
  const id = eventId();
  await h.sql(
    `INSERT INTO stripe_events (id, type, status, processed_at)
     VALUES ($1, 'invoice.payment_failed', 'processing', now() - interval '30 seconds')`,
    [id]
  );
  const before = await row(id);
  await expect(handleWebhookEvent(failedPayment(id, customer))).rejects.toMatchObject({
    code: "STRIPE_EVENT_IN_PROGRESS",
    statusCode: 409,
  });
  expect(await stage()).toBe(0);
  const after = await row(id);
  expect(after.status).toBe("processing");
  expect(after.processed_at).toBe(before.processed_at);
});

it("T-653: a stale 'processed' row is never dispatched again", async () => {
  const { handleWebhookEvent } = await import("../../server/services/stripe.service");
  const { customer, stage } = await setup();
  const id = eventId();
  await h.sql(
    `INSERT INTO stripe_events (id, type, status, processed_at)
     VALUES ($1, 'invoice.payment_failed', 'processed', now() - interval '30 days')`,
    [id]
  );
  await handleWebhookEvent(failedPayment(id, customer));
  expect(await stage()).toBe(0);
});

it("T-653: a failed dispatch releases the claim so the retry is processed", async () => {
  const { handleWebhookEvent } = await import("../../server/services/stripe.service");
  const { customer, stage } = await setup();
  const id = eventId();
  const bad = {
    id,
    type: "checkout.session.completed",
    // Not a uuid: the subscription lookup fails inside the handler.
    data: { object: { id: "cs_test", metadata: { companyId: "not-a-uuid" } } },
  } as unknown as Stripe.Event;
  await expect(handleWebhookEvent(bad)).rejects.toBeDefined();
  expect(await row(id)).toBeUndefined();
  await handleWebhookEvent(failedPayment(id, customer));
  expect(await stage()).toBe(1);
  expect((await row(id)).status).toBe("processed");
});

it("T-653: only the lease holder can complete or release a claim", async () => {
  const { storage } = await import("../../server/storage");
  const id = eventId();
  const first = await storage.claimStripeEvent(id, "x", 60_000);
  expect(first.outcome).toBe("claimed");
  if (first.outcome !== "claimed") return;
  await h.sql(
    `UPDATE stripe_events SET processed_at = now() - interval '10 minutes' WHERE id = $1`,
    [id]
  );
  const stale = (await row(id)).processed_at;
  // The holder's token no longer matches (the row changed): its complete/release are fenced out.
  expect(await storage.completeStripeEvent(id, first.lease)).toBe(false);
  await storage.releaseStripeEvent(id, first.lease);
  expect((await row(id)).processed_at).toBe(stale);
  const takeover = await storage.claimStripeEvent(id, "x", 60_000);
  expect(takeover.outcome).toBe("claimed");
  if (takeover.outcome !== "claimed") return;
  expect(await storage.completeStripeEvent(id, takeover.lease)).toBe(true);
  expect((await storage.claimStripeEvent(id, "x", 60_000)).outcome).toBe("processed");
});

it("T-653: a slow owner is fenced out after a takeover", async () => {
  const { storage } = await import("../../server/storage");
  const id = eventId();
  const a = await storage.claimStripeEvent(id, "x", 60_000);
  if (a.outcome !== "claimed") throw new Error("A should claim");
  await h.sql(
    `UPDATE stripe_events SET processed_at = now() - interval '10 minutes' WHERE id = $1`,
    [id]
  );
  const b = await storage.claimStripeEvent(id, "x", 60_000);
  if (b.outcome !== "claimed") throw new Error("B should take over");
  expect(await storage.completeStripeEvent(id, a.lease)).toBe(false);
  expect((await row(id)).status).toBe("processing");
  expect(await storage.completeStripeEvent(id, b.lease)).toBe(true);
  expect((await row(id)).status).toBe("processed");
});

it("T-653: two racing takeovers of a stale claim produce exactly one owner", async (ctx) => {
  ctx.skip(!h.concurrencySupported);
  const { storage } = await import("../../server/storage");
  const id = eventId();
  await h.sql(
    `INSERT INTO stripe_events (id, type, status, processed_at)
     VALUES ($1, 'x', 'processing', now() - interval '10 minutes')`,
    [id]
  );
  const results = await Promise.all([
    storage.claimStripeEvent(id, "x", 60_000),
    storage.claimStripeEvent(id, "x", 60_000),
  ]);
  expect(results.filter((r) => r.outcome === "claimed")).toHaveLength(1);
});
