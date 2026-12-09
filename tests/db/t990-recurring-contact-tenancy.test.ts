/**
 * T-990: a recurring invoice template must never store another tenant's contactId, even when a
 * customerName is supplied. Another tenant's (or a missing) contact is a 404 and nothing is
 * stored; null clears the link.
 */
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

const base = (t: Tenant) => `/api/companies/${t.company.id}/recurring-invoices`;

const body = (extra: Record<string, unknown> = {}) => ({
  customerName: "T990 Customer",
  frequency: "monthly",
  startDate: "2031-01-15",
  lines: [{ description: "Retainer", quantity: 1, unitPrice: 100, vatRate: 0.05 }],
  ...extra,
});

async function contact(t: Tenant, name: string): Promise<string> {
  const r = await h.sql<{ id: string }>(
    `INSERT INTO customer_contacts (company_id, name) VALUES ($1, $2) RETURNING id`,
    [t.company.id, name]
  );
  return r[0].id;
}

async function templates(t: Tenant) {
  return h.sql<{ id: string; contact_id: string | null; customer_name: string }>(
    `SELECT id, contact_id, customer_name FROM recurring_invoices WHERE company_id = $1 ORDER BY id`,
    [t.company.id]
  );
}

describe("[T-990] recurring invoice contactId ownership", () => {
  it("POST with another tenant's contactId (and a customerName) is a 404 and stores nothing", async () => {
    const a = await h.createTenant({ name: "T990-A" });
    const b = await h.createTenant({ name: "T990-B" });
    const foreign = await contact(b, "B contact");
    const res = await a.as.post(base(a), body({ contactId: foreign }));
    expect(res.status, res.text).toBe(404);
    expect(res.body.code).toBe("CONTACT_NOT_FOUND");
    expect(await templates(a)).toEqual([]);
  });

  it("POST with a missing contactId is a 404", async () => {
    const a = await h.createTenant({ name: "T990-miss" });
    const res = await a.as.post(base(a), body({ contactId: randomUUID() }));
    expect(res.status, res.text).toBe(404);
    expect(res.body.code).toBe("CONTACT_NOT_FOUND");
    expect(await templates(a)).toEqual([]);
  });

  it("POST with its own contact works", async () => {
    const a = await h.createTenant({ name: "T990-own" });
    const own = await contact(a, "A contact");
    const res = await a.as.post(base(a), body({ contactId: own }));
    expect(res.status, res.text).toBe(200);
    expect(res.body.contactId).toBe(own);
  });

  it("PATCH with another tenant's contactId is a 404 and the row is unchanged", async () => {
    const a = await h.createTenant({ name: "T990-pa" });
    const b = await h.createTenant({ name: "T990-pb" });
    const own = await contact(a, "A contact");
    const foreign = await contact(b, "B contact");
    const created = await a.as.post(base(a), body({ contactId: own }));
    expect(created.status, created.text).toBe(200);
    const before = await templates(a);

    const res = await a.as.patch(`/api/recurring-invoices/${created.body.id}`, {
      customerName: "Renamed",
      contactId: foreign,
    });
    expect(res.status, res.text).toBe(404);
    expect(res.body.code).toBe("CONTACT_NOT_FOUND");
    expect(await templates(a)).toEqual(before);

    const missing = await a.as.patch(`/api/recurring-invoices/${created.body.id}`, {
      contactId: randomUUID(),
    });
    expect(missing.status, missing.text).toBe(404);
    expect(missing.body.code).toBe("CONTACT_NOT_FOUND");
    expect(await templates(a)).toEqual(before);
  });

  it("PATCH with its own contact works, and null clears the link", async () => {
    const a = await h.createTenant({ name: "T990-pc" });
    const own = await contact(a, "A contact");
    const created = await a.as.post(base(a), body());
    expect(created.status, created.text).toBe(200);
    const url = `/api/recurring-invoices/${created.body.id}`;

    const set = await a.as.patch(url, { customerName: "Named", contactId: own });
    expect(set.status, set.text).toBe(200);
    expect(set.body.contactId).toBe(own);

    const cleared = await a.as.patch(url, { customerName: "Named", contactId: null });
    expect(cleared.status, cleared.text).toBe(200);
    expect(cleared.body.contactId).toBeNull();
    expect((await templates(a))[0].contact_id).toBeNull();
  });

  it("PATCH {contactId: null} alone clears the link and keeps the customer name", async () => {
    const a = await h.createTenant({ name: "T990-null" });
    const own = await contact(a, "A contact");
    const created = await a.as.post(base(a), body({ contactId: own, customerName: "Kept name" }));
    expect(created.status, created.text).toBe(200);
    const res = await a.as.patch(`/api/recurring-invoices/${created.body.id}`, { contactId: null });
    expect(res.status, res.text).toBe(200);
    const row = (await templates(a))[0];
    expect(row.contact_id).toBeNull();
    expect(row.customer_name).toBe("Kept name");
  });

  it("PATCH {customerName} still saves after the linked contact was deleted", async () => {
    const a = await h.createTenant({ name: "T990-del" });
    const own = await contact(a, "A contact");
    const created = await a.as.post(base(a), body({ contactId: own }));
    expect(created.status, created.text).toBe(200);
    await h.sql(`DELETE FROM customer_contacts WHERE id = $1`, [own]);
    const res = await a.as.patch(`/api/recurring-invoices/${created.body.id}`, {
      customerName: "Renamed after delete",
    });
    expect(res.status, res.text).toBe(200);
    expect((await templates(a))[0].customer_name).toBe("Renamed after delete");
  });
});
