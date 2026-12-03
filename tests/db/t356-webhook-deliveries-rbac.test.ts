/**
 * T-356: GET /api/webhooks/:id/deliveries returns full event payloads (invoices, payments,
 * customer names) and the customer endpoint's response body, so it needs settings.company like
 * the sibling list route. Another tenant's endpoint is a 404 identical to a missing id.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function seedEndpoint(t: Tenant): Promise<string> {
  const rows = await h.sql<{ id: string }>(
    `INSERT INTO webhook_endpoints (company_id, url, secret, events, is_active)
     VALUES ($1, 'https://t356.example.test/webhook', 't356-signing', 'invoice.issued', true)
     RETURNING id`,
    [t.company.id]
  );
  return rows[0].id;
}

describe("[T-356] webhook delivery history needs settings.company", () => {
  for (const role of ["viewer", "employee"] as const) {
    it(`${role} gets 403`, async () => {
      const t = await h.createTenant({ name: `T356-${role}`, role });
      const id = await seedEndpoint(t);
      const res = await t.as.get(`/api/webhooks/${id}/deliveries`);
      expect(res.status, res.text).toBe(403);
      expect(res.body).toMatchObject({ code: "PERMISSION_DENIED" });
    });
  }

  // T-360: HEAD is gated like GET (it used to fall through to reports.read and run the handler).
  it("viewer gets 403 on HEAD too", async () => {
    const t = await h.createTenant({ name: "T360-head", role: "viewer" });
    const id = await seedEndpoint(t);
    const res = await t.as.request("HEAD", `/api/webhooks/${id}/deliveries`);
    expect(res.status).toBe(403);
  });

  it("owner gets 200", async () => {
    const t = await h.createTenant({ name: "T356-owner", role: "owner" });
    const id = await seedEndpoint(t);
    const res = await t.as.get(`/api/webhooks/${id}/deliveries`);
    expect(res.status, res.text).toBe(200);
  });

  it("a member of another tenant gets the same 404 as a missing id", async () => {
    const a = await h.createTenant({ name: "T356-A", role: "owner" });
    const b = await h.createTenant({ name: "T356-B", role: "owner" });
    const id = await seedEndpoint(b);
    const foreign = await a.as.get(`/api/webhooks/${id}/deliveries`);
    const missing = await a.as.get(`/api/webhooks/00000000-0000-4000-8000-000000000000/deliveries`);
    expect(foreign.status, foreign.text).toBe(404);
    expect(missing.status, missing.text).toBe(404);
    const strip = ({ requestId: _requestId, ...rest }: Record<string, unknown>) => rest;
    expect(strip(foreign.body)).toEqual(strip(missing.body));
  });
});
