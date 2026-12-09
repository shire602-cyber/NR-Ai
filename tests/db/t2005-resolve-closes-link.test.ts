/**
 * T-2005: resolving a payment held for review closes its payment link (processing -> cancelled)
 * in the same transaction; a link in any other status is left alone; another company gets 404.
 */
import { afterEach, describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { dubaiToday } from "../helpers/dates";

const h = useHarness();

async function invoice(t: Tenant) {
  const c = await t.as.post(`/api/companies/${t.company.id}/customer-contacts`, {
    name: "Link Payer LLC",
    email: "payer@t2005.example",
  });
  const inv = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
    contactId: c.body.id,
    date: dubaiToday(),
    lines: [{ description: "Subscription", quantity: 1, unitPrice: 1000, vatRate: 5 }],
  });
  expect(inv.status, inv.text).toBe(200);
  return inv.body as { id: string };
}

async function seed(t: Tenant, invId: string, eventId: string, linkStatus: string) {
  const [link] = await h.sql(
    `INSERT INTO payment_links (company_id, invoice_id, provider, token_hash, amount_fils,
       currency, status, expires_at)
     VALUES ($1, $2, 'stripe', $3, 105000, 'AED', $4, now() + interval '1 day')
     RETURNING id`,
    [t.company.id, invId, `hash_${eventId}`, linkStatus]
  );
  await h.sql(
    `INSERT INTO payment_gateway_events (provider, event_id, type, payment_link_id, outcome, received_at)
     VALUES ('stripe', $1, 'checkout.session.completed', $2, 'needs_review', now())`,
    [eventId, link.id]
  );
  return link.id as string;
}

const linkStatus = async (id: string) =>
  (await h.sql(`SELECT status FROM payment_links WHERE id = $1`, [id]))[0].status;

describe("T-2005 resolve closes the payment link", () => {
  it("cancels a processing link, marks the event reviewed and logs it", async () => {
    const t = await h.createTenant();
    const inv = await invoice(t);
    const linkId = await seed(t, inv.id, "evt_c1", "processing");
    const res = await t.as.post(
      `/api/companies/${t.company.id}/payment-links/needs-review/evt_c1/resolve`,
      { provider: "stripe" }
    );
    expect(res.status, res.text).toBe(200);
    expect(await linkStatus(linkId)).toBe("cancelled");
    const [ev] = await h.sql(
      `SELECT outcome FROM payment_gateway_events WHERE event_id = 'evt_c1'`
    );
    expect(ev.outcome).toBe("reviewed");
    const logs = await h.sql(
      `SELECT description FROM activity_logs WHERE company_id = $1 AND action = 'payment_link.review_resolved'`,
      [t.company.id]
    );
    expect(logs[0].description).toContain("Payment link cancelled.");
  });

  it("leaves a link that is not processing unchanged", async () => {
    const t = await h.createTenant();
    const inv = await invoice(t);
    for (const status of ["paid", "expired", "cancelled"]) {
      const eventId = `evt_${status}`;
      const linkId = await seed(t, inv.id, eventId, status);
      const res = await t.as.post(
        `/api/companies/${t.company.id}/payment-links/needs-review/${eventId}/resolve`,
        { provider: "stripe" }
      );
      expect(res.status, res.text).toBe(200);
      expect(await linkStatus(linkId), status).toBe(status);
    }
  });

  it("another company gets 404 and the link stays processing", async () => {
    const a = await h.createTenant();
    const b = await h.createTenant();
    const inv = await invoice(a);
    const linkId = await seed(a, inv.id, "evt_x", "processing");
    const res = await b.as.post(
      `/api/companies/${b.company.id}/payment-links/needs-review/evt_x/resolve`,
      { provider: "stripe" }
    );
    expect(res.status, res.text).toBe(404);
    expect(await linkStatus(linkId)).toBe("processing");
  });
});

// Re-delivery after resolve: the cancelled link is claimable again.
const SECRET = "whsec_test_t2005";
afterEach(async () => {
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.INVOICE_PAYMENTS_ENABLED;
  delete process.env.STRIPE_INVOICE_WEBHOOK_SECRET;
  const { setStripeFetch } = await import("../../server/services/payments");
  setStripeFetch(null);
});

async function heldForReview() {
  process.env.STRIPE_SECRET_KEY = "sk_test_t2005";
  process.env.INVOICE_PAYMENTS_ENABLED = "true";
  process.env.STRIPE_INVOICE_WEBHOOK_SECRET = SECRET;
  const { setStripeFetch, signStripePayload } = await import("../../server/services/payments");
  setStripeFetch(async (url) => {
    if (url.endsWith("/checkout/sessions")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: `cs_test_${Math.random().toString(36).slice(2)}`,
          url: "https://checkout.stripe.com/c/pay/x",
        }),
      };
    }
    if (url.includes("/payment_intents/")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ latest_charge: { balance_transaction: { fee: 0, currency: "aed" } } }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  });
  const t = await h.createTenant();
  const inv = await invoice(t);
  await t.as.patch(`/api/invoices/${inv.id}/status`, { status: "sent" });
  const share = await t.as.post(`/api/invoices/${inv.id}/share`);
  const co = await h.anon.post(`/api/portal/public-invoices/${share.body.token}/pay`, {});
  expect(co.status, co.text).toBe(200);
  const [link] = await h.sql(
    `SELECT id, provider_session_id FROM payment_links WHERE invoice_id = $1`,
    [inv.id]
  );
  const run = Math.random().toString(36).slice(2);
  const deliver = (name: string, pi: string) => {
    const eventId = `${name}_${run}`;
    const payload = JSON.stringify({
      id: eventId,
      type: "checkout.session.completed",
      data: {
        object: {
          id: link.provider_session_id,
          payment_status: "paid",
          amount_total: 105000,
          currency: "aed",
          payment_intent: pi,
          client_reference_id: link.id,
          metadata: { payment_link_id: link.id },
        },
      },
    });
    return h.anon.post("/api/webhooks/invoice-payments/stripe", undefined, {
      raw: payload,
      headers: {
        "Content-Type": "application/json",
        "Stripe-Signature": signStripePayload(payload, SECRET),
      },
    });
  };
  expect((await deliver("evt_a", "pi_same")).body.status).toBe("processed");
  const [pay] = await h.sql(`SELECT id FROM invoice_payments WHERE invoice_id = $1`, [inv.id]);
  await h.sql(
    `INSERT INTO invoice_payments (invoice_id, company_id, amount, date, method, reference, created_by)
     VALUES ($1, $2, -1050, now(), 'payment_reversal', $3, $4)`,
    [inv.id, t.company.id, pay.id, t.user.id]
  );
  // The seeded reversal does not reopen the invoice the way the reversal seam does.
  await h.sql(`UPDATE invoices SET status = 'sent' WHERE id = $1`, [inv.id]);
  // Back to claimable, as a crashed or expired earlier attempt would leave it.
  await h.sql(`UPDATE payment_links SET status = 'active' WHERE id = $1`, [link.id]);
  expect((await deliver("evt_b", "pi_same")).body.status).toBe("needs_review");
  expect(await linkStatus(link.id)).toBe("processing");
  const res = await t.as.post(
    `/api/companies/${t.company.id}/payment-links/needs-review/evt_b_${run}/resolve`,
    { provider: "stripe" }
  );
  expect(res.status, res.text).toBe(200);
  expect(await linkStatus(link.id)).toBe("cancelled");
  const count = async () =>
    (await h.sql(`SELECT id FROM invoice_payments WHERE invoice_id = $1`, [inv.id])).length;
  return { link, deliver, count };
}

describe("T-2005 re-delivery after resolve", () => {
  it("a later paid event with the same reference is held for review again, no new payment", async () => {
    const { link, deliver, count } = await heldForReview();
    const before = await count();
    const again = await deliver("evt_c", "pi_same");
    expect(again.status, again.text).toBe(200);
    expect(again.body.status).toBe("needs_review");
    expect(await count()).toBe(before);
    expect(await linkStatus(link.id)).toBe("processing");
  });

  it("a paid event with a different reference records exactly once", async () => {
    const { link, deliver, count } = await heldForReview();
    const before = await count();
    const fresh = await deliver("evt_d", "pi_other");
    expect(fresh.status, fresh.text).toBe(200);
    expect(fresh.body.status).toBe("processed");
    expect(await count()).toBe(before + 1);
    expect(await linkStatus(link.id)).toBe("paid");
    expect((await deliver("evt_e", "pi_other")).body.status).toBe("duplicate");
    expect(await count()).toBe(before + 1);
  });
});
