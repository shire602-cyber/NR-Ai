/**
 * T-333: mutating routes that used to fall through to documents.write (employee holds it) now carry
 * central POLICY_RULES entries: receipt revise, PO receive, payment links, company FX rates (all
 * ledger.post) and the Google Sheets connector (settings.company).
 *
 * The central policy answers before the handler, so an employee is refused with 403 whatever the
 * body; a bookkeeper (ledger.post, no settings.company) gets past the policy; a user from another
 * company gets 404 (row ids and named companies are no existence oracle).
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function addMember(owner: Tenant, member: Tenant, role: string) {
  await h.sql(`INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, $3)`, [
    owner.company.id,
    member.user.id,
    role,
  ]);
}

async function fixture() {
  const owner = await h.createTenant({ name: "T333-Owner" });
  const employee = await h.createTenant({ name: "T333-Employee" });
  const bookkeeper = await h.createTenant({ name: "T333-Bookkeeper" });
  const stranger = await h.createTenant({ name: "T333-Stranger" });
  await addMember(owner, employee, "employee");
  await addMember(owner, bookkeeper, "bookkeeper");

  const [receipt] = await h.sql<{ id: string }>(
    `INSERT INTO receipts (company_id, merchant, date, amount, vat_amount, currency, uploaded_by)
     VALUES ($1, 'T333 Merchant', now(), 100, 5, 'AED', $2) RETURNING id`,
    [owner.company.id, owner.user.id]
  );
  const po = await owner.as.post(`/api/companies/${owner.company.id}/purchase-orders`, {
    vendorName: "T333 Supplier",
    date: new Date().toISOString().slice(0, 10),
    lines: [{ description: "Widget", quantity: 1, unitPrice: 10, vatRate: 5 }],
  });
  expect([200, 201], po.text).toContain(po.status);
  const c = `/api/companies/${owner.company.id}`;
  const missing = randomUUID();
  const rate = {
    fromCurrency: "USD",
    toCurrency: "AED",
    rate: 3.6725,
    effectiveDate: new Date().toISOString().slice(0, 10),
  };
  return {
    owner,
    employee,
    bookkeeper,
    stranger,
    routes: [
      {
        name: "receipt revise",
        method: "post" as const,
        url: `/api/receipts/${receipt.id}/revise`,
        body: { reason: "fix" },
        rowRoute: true,
      },
      {
        name: "PO receive",
        method: "post" as const,
        url: `/api/purchase-orders/${po.body.id}/receive`,
        body: {},
        rowRoute: true,
      },
      {
        name: "payment link create",
        method: "post" as const,
        url: `${c}/invoices/${missing}/payment-links`,
        body: {},
      },
      {
        name: "payment link cancel",
        method: "post" as const,
        url: `${c}/payment-links/${missing}/cancel`,
        body: {},
      },
      {
        name: "company FX rate create",
        method: "post" as const,
        url: `${c}/exchange-rates`,
        body: rate,
      },
      {
        name: "company FX rate delete",
        method: "delete" as const,
        url: `${c}/exchange-rates/${missing}`,
        body: undefined,
      },
    ],
  };
}

describe("T-333 RBAC fall-throughs", () => {
  it("ledger.post routes: employee 403, bookkeeper passes the policy, stranger 404", async () => {
    const f = await fixture();
    for (const route of f.routes) {
      const call = (t: Tenant) =>
        route.method === "delete" ? t.as.delete(route.url) : t.as.post(route.url, route.body);

      const emp = await call(f.employee);
      expect(emp.status, `${route.name} employee: ${emp.text}`).toBe(403);

      const bk = await call(f.bookkeeper);
      expect(bk.status, `${route.name} bookkeeper: ${bk.text}`).not.toBe(403);

      const foreign = await call(f.stranger);
      expect(foreign.status, `${route.name} stranger: ${foreign.text}`).toBe(404);
    }
  });

  it("the owner still reaches the handlers (FX rate create and delete round-trip)", async () => {
    const f = await fixture();
    const c = `/api/companies/${f.owner.company.id}`;
    const created = await f.bookkeeper.as.post(`${c}/exchange-rates`, {
      fromCurrency: "EUR",
      toCurrency: "AED",
      rate: 4.0,
      effectiveDate: new Date().toISOString().slice(0, 10),
    });
    expect([200, 201], created.text).toContain(created.status);
    const del = await f.employee.as.delete(`${c}/exchange-rates/${created.body.id}`);
    expect(del.status, del.text).toBe(403);
    const ok = await f.owner.as.delete(`${c}/exchange-rates/${created.body.id}`);
    expect(ok.status, ok.text).toBe(200);
  });

  it("Google Sheets connector writes need settings.company", async () => {
    const f = await fixture();
    const kinds = [
      "export/invoices",
      "export/expenses",
      "export/journal-entries",
      "export/chart-of-accounts",
      "import/invoices",
      "import/expenses",
      "export/custom",
    ];
    for (const kind of kinds) {
      const url = `/api/integrations/google-sheets/${kind}`;
      const body = {
        companyId: f.owner.company.id,
        sheetUrl: "https://docs.google.com/spreadsheets/d/abcdefghijklmnop/edit",
      };
      for (const who of [f.employee, f.bookkeeper]) {
        const r = await who.as.post(url, body);
        expect(r.status, `${kind}: ${r.text}`).toBe(403);
      }
      // The owner passes the policy; the connector is not configured in tests (400) or the body
      // is rejected by the handler's own validation, never a 403.
      const owner = await f.owner.as.post(url, body);
      expect(owner.status, `${kind} owner: ${owner.text}`).not.toBe(403);
      expect(owner.status, `${kind} owner: ${owner.text}`).toBeLessThan(500);

      const foreign = await f.stranger.as.post(url, body);
      expect(foreign.status, `${kind} stranger: ${foreign.text}`).toBe(404);
    }
  });
});
