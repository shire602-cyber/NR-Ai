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
  receivedAt: string,
  detail: string | null = null
) {
  const [link] = await h.sql(
    `INSERT INTO payment_links (company_id, invoice_id, provider, token_hash, amount_fils,
       currency, status, expires_at)
     VALUES ($1, $2, 'stripe', $3, 105000, 'AED', 'processing', now() + interval '1 day')
     RETURNING id`,
    [t.company.id, invId, `hash_${eventId}`]
  );
  await h.sql(
    `INSERT INTO payment_gateway_events (provider, event_id, type, payment_link_id, outcome, received_at, detail)
     VALUES ('stripe', $1, 'checkout.session.completed', $2, $3, $4, $5)`,
    [eventId, link.id, outcome, receivedAt, detail]
  );
}

describe("T-782 payments needing review", () => {
  it("lists only the caller's needs_review events, newest first, and paginates", async () => {
    const a = await h.createTenant();
    const b = await h.createTenant();
    const invA = await invoice(a);
    await seedEvent(a, invA.id, "evt_old", "needs_review", "2026-01-01T10:00:00Z");
    await seedEvent(
      a,
      invA.id,
      "evt_new",
      "needs_review",
      "2026-02-01T10:00:00Z",
      JSON.stringify({ reference: "stripe:pi_777", amountFils: 120000 })
    );
    await seedEvent(a, invA.id, "evt_done", "processed", "2026-03-01T10:00:00Z");

    const res = await a.as.get(`/api/companies/${a.company.id}/payment-links/needs-review`);
    expect(res.status, res.text).toBe(200);
    expect(res.body.total).toBe(2);
    expect(res.body.items.map((i: any) => i.reference)).toEqual([
      "stripe:pi_777",
      "stripe:evt_old",
    ]);
    expect(res.body.items[0]).toMatchObject({
      invoiceNumber: invA.number,
      amount: 1200,
      currency: "AED",
      provider: "stripe",
      amountSource: "gateway",
    });
    expect(res.body.items[1].amountSource).toBe("link");

    const page = await a.as.get(
      `/api/companies/${a.company.id}/payment-links/needs-review?limit=1&offset=1`
    );
    expect(page.body.total).toBe(2);
    expect(page.body.items.map((i: any) => i.reference)).toEqual(["stripe:evt_old"]);

    const other = await b.as.get(`/api/companies/${b.company.id}/payment-links/needs-review`);
    expect(other.status, other.text).toBe(200);
    expect(other.body).toMatchObject({ total: 0, items: [] });

    const cross = await b.as.get(`/api/companies/${a.company.id}/payment-links/needs-review`);
    expect(cross.status).toBe(404);
  });

  it("resolving removes the event from the list and total; another tenant gets 404", async () => {
    const a = await h.createTenant();
    const b = await h.createTenant();
    const invA = await invoice(a);
    await seedEvent(a, invA.id, "evt_r1", "needs_review", "2026-01-01T10:00:00Z");
    await seedEvent(a, invA.id, "evt_r2", "needs_review", "2026-01-02T10:00:00Z");
    const base = `/api/companies/${a.company.id}/payment-links/needs-review`;

    const cross = await b.as.post(
      `/api/companies/${b.company.id}/payment-links/needs-review/evt_r1/resolve`,
      { provider: "stripe" }
    );
    expect(cross.status, cross.text).toBe(404);
    const crossUrl = await b.as.post(`${base}/evt_r1/resolve`, { provider: "stripe" });
    expect(crossUrl.status, crossUrl.text).toBe(404);
    expect((await a.as.get(base)).body.total).toBe(2);

    // The key is (provider, event_id): a different provider with the same event id is not found.
    const wrong = await a.as.post(`${base}/evt_r1/resolve`, { provider: "other" });
    expect(wrong.status, wrong.text).toBe(404);
    expect((await a.as.get(base)).body.total).toBe(2);

    const ok = await a.as.post(`${base}/evt_r1/resolve`, {
      provider: "stripe",
      note: "refunded at gateway",
    });
    expect(ok.status, ok.text).toBe(200);
    const list = await a.as.get(base);
    expect(list.body.total).toBe(1);
    expect(list.body.items.map((i: any) => i.eventId)).toEqual(["evt_r2"]);
    const [ev] = await h.sql(
      `SELECT outcome FROM payment_gateway_events WHERE event_id = 'evt_r1'`
    );
    expect(ev.outcome).toBe("reviewed");
    const logs = await h.sql(
      `SELECT entity_id FROM activity_logs WHERE company_id = $1 AND action = 'payment_link.review_resolved'`,
      [a.company.id]
    );
    expect(logs).toHaveLength(1);
    expect(logs[0].entity_id).toBe(invA.id);

    expect((await a.as.post(`${base}/evt_r1/resolve`, { provider: "stripe" })).status).toBe(404);
    expect(
      (await a.as.post(`${base}/evt_r2/resolve`, { provider: "stripe", extra: 1 })).status
    ).toBe(400);
  });

  it("viewer and employee get 403 on the list and resolve; an accountant gets 200", async () => {
    const t = await h.createTenant();
    const inv = await invoice(t);
    await seedEvent(t, inv.id, "evt_rbac", "needs_review", "2026-01-01T10:00:00Z");
    const base = `/api/companies/${t.company.id}/payment-links/needs-review`;
    for (const role of ["viewer", "employee"]) {
      await h.sql(`UPDATE company_users SET role = $2 WHERE company_id = $1`, [t.company.id, role]);
      expect((await t.as.get(base)).status, role).toBe(403);
      expect(
        (await t.as.post(`${base}/evt_rbac/resolve`, { provider: "stripe" })).status,
        role
      ).toBe(403);
    }
    await h.sql(`UPDATE company_users SET role = 'accountant' WHERE company_id = $1`, [
      t.company.id,
    ]);
    expect((await t.as.get(base)).status).toBe(200);
    expect((await t.as.post(`${base}/evt_rbac/resolve`, { provider: "stripe" })).status).toBe(200);
  });
});
