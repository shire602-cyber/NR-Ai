/**
 * T-782: gateway events that ended as needs_review are listed to staff, company-scoped, newest
 * first and paginated, so a failed best-effort notification never hides them.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { dubaiToday } from "../helpers/dates";

const h = useHarness();

async function invoice(t: Tenant) {
  const c = await t.as.post(`/api/companies/${t.company.id}/customer-contacts`, {
    name: "Reviewed Payer LLC",
    email: "payer@review.example",
  });
  const inv = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
    contactId: c.body.id,
    date: dubaiToday(),
    lines: [{ description: "Subscription", quantity: 1, unitPrice: 1000, vatRate: 5 }],
  });
  expect(inv.status, inv.text).toBe(200);
  return inv.body as { id: string; number: string };
}

async function seedEvent(
  t: Tenant,
  invId: string,
  eventId: string,
  outcome: string,
  receivedAt: string
) {
  const [link] = await h.sql(
    `INSERT INTO payment_links (company_id, invoice_id, provider, token_hash, amount_fils,
       currency, status, expires_at)
     VALUES ($1, $2, 'stripe', $3, 105000, 'AED', 'processing', now() + interval '1 day')
     RETURNING id`,
    [t.company.id, invId, `hash_${eventId}`]
  );
  await h.sql(
    `INSERT INTO payment_gateway_events (provider, event_id, type, payment_link_id, outcome, received_at)
     VALUES ('stripe', $1, 'checkout.session.completed', $2, $3, $4)`,
    [eventId, link.id, outcome, receivedAt]
  );
}

describe("T-782 payments needing review", () => {
  it("lists only the caller's needs_review events, newest first, and paginates", async () => {
    const a = await h.createTenant();
    const b = await h.createTenant();
    const invA = await invoice(a);
    await seedEvent(a, invA.id, "evt_old", "needs_review", "2026-01-01T10:00:00Z");
    await seedEvent(a, invA.id, "evt_new", "needs_review", "2026-02-01T10:00:00Z");
    await seedEvent(a, invA.id, "evt_done", "processed", "2026-03-01T10:00:00Z");

    const res = await a.as.get(`/api/companies/${a.company.id}/payment-links/needs-review`);
    expect(res.status, res.text).toBe(200);
    expect(res.body.total).toBe(2);
    expect(res.body.items.map((i: any) => i.reference)).toEqual(["evt_new", "evt_old"]);
    expect(res.body.items[0]).toMatchObject({
      invoiceNumber: invA.number,
      amount: 1050,
      currency: "AED",
      provider: "stripe",
    });

    const page = await a.as.get(
      `/api/companies/${a.company.id}/payment-links/needs-review?limit=1&offset=1`
    );
    expect(page.body.total).toBe(2);
    expect(page.body.items.map((i: any) => i.reference)).toEqual(["evt_old"]);

    const other = await b.as.get(`/api/companies/${b.company.id}/payment-links/needs-review`);
    expect(other.status, other.text).toBe(200);
    expect(other.body).toMatchObject({ total: 0, items: [] });

    const cross = await b.as.get(`/api/companies/${a.company.id}/payment-links/needs-review`);
    expect(cross.status).toBe(404);
  });
});
