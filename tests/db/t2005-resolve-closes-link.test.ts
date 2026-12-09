/**
 * T-2005: resolving a payment held for review closes its payment link (processing -> cancelled)
 * in the same transaction; a link in any other status is left alone; another company gets 404.
 */
import { describe, expect, it } from "vitest";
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
    expect(logs[0].description).toContain("payment link cancelled");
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
