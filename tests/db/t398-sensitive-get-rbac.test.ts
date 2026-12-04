/**
 * T-398: sensitive GET routes that used to fall through to the default reports.read (held by a
 * viewer) now carry central READ rules: webhook deliveries (settings.company), integration sync
 * history (settings.company), a corporate-tax return's audit trail (admins, approvers, ledger
 * posters) and the e-invoice dead-letter list (settings.company).
 *
 * For each route: a viewer is refused with 403 PERMISSION_DENIED on GET and HEAD, the owner gets
 * 200, and a user from another company gets 404 (never a 403, so ids are no existence oracle).
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function call(t: Tenant, method: "GET" | "HEAD", url: string) {
  const res = await fetch(`${h.baseUrl}${url}`, {
    method,
    headers: { Authorization: `Bearer ${t.token}` },
  });
  const text = await res.text();
  return { status: res.status, text };
}

async function fixture() {
  const owner = await h.createTenant({ name: "T398-Owner" });
  const viewer = await h.createTenant({ name: "T398-Viewer" });
  const stranger = await h.createTenant({ name: "T398-Stranger" });
  await h.sql(`INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'viewer')`, [
    owner.company.id,
    viewer.user.id,
  ]);
  const [endpoint] = await h.sql<{ id: string }>(
    `INSERT INTO webhook_endpoints (company_id, url, secret, events, created_by)
     VALUES ($1, 'https://t398.example.test/hook', 't398-secret', 'invoice.issued', $2) RETURNING id`,
    [owner.company.id, owner.user.id]
  );
  const [ctReturn] = await h.sql<{ id: string }>(
    `INSERT INTO corporate_tax_returns (company_id, tax_period_start, tax_period_end, total_revenue, status)
     VALUES ($1, '2025-01-01', '2025-12-31', 0, 'draft') RETURNING id`,
    [owner.company.id]
  );
  const c = owner.company.id;
  return {
    owner,
    viewer,
    stranger,
    routes: [
      { name: "webhook deliveries", url: `/api/webhooks/${endpoint.id}/deliveries` },
      { name: "integration sync history", url: `/api/integrations/sync-history?companyId=${c}` },
      {
        name: "corporate-tax return audit",
        url: `/api/corporate-tax/returns/${ctReturn.id}/audit`,
      },
      {
        name: "e-invoice dead letters",
        url: `/api/companies/${c}/einvoicing/exchange/events/dead`,
      },
    ],
  };
}

describe("T-398 sensitive GET routes", () => {
  it("viewer 403 PERMISSION_DENIED on GET and HEAD, owner 200, stranger 404", async () => {
    const f = await fixture();
    for (const route of f.routes) {
      const get = await call(f.viewer, "GET", route.url);
      expect(get.status, `${route.name} viewer GET: ${get.text}`).toBe(403);
      expect(JSON.parse(get.text).code, `${route.name} viewer GET code`).toBe("PERMISSION_DENIED");
      const head = await call(f.viewer, "HEAD", route.url);
      expect(head.status, `${route.name} viewer HEAD`).toBe(403);

      const own = await call(f.owner, "GET", route.url);
      expect(own.status, `${route.name} owner GET: ${own.text}`).toBe(200);

      for (const method of ["GET", "HEAD"] as const) {
        const foreign = await call(f.stranger, method, route.url);
        expect(foreign.status, `${route.name} stranger ${method}: ${foreign.text}`).toBe(404);
      }
    }
  });

  it("an unknown row id is a 404 for the owner, not a policy refusal", async () => {
    const f = await fixture();
    const missing = randomUUID();
    const res = await call(f.owner, "GET", `/api/webhooks/${missing}/deliveries`);
    expect(res.status, res.text).toBe(404);
  });

  it("sync-history needs exactly one companyId in the query (400 when missing or repeated)", async () => {
    const f = await fixture();
    const a = f.owner.company.id;
    const b = f.stranger.company.id;
    const missing = await call(f.owner, "GET", "/api/integrations/sync-history");
    expect(missing.status, missing.text).toBe(400);
    const repeated = await call(
      f.owner,
      "GET",
      `/api/integrations/sync-history?companyId=${a}&companyId=${b}`
    );
    expect(repeated.status, repeated.text).toBe(400);
  });
});
