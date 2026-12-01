/**
 * T-179 batch 6: the in-route company guards of fixed-assets, reconciliation-rules, cost-centers,
 * recurring-invoices, purchase-orders, invoice-share (send-email / send-reminder) and journal
 * answered 403 "Access denied" for a company the caller cannot reach, which tells a stranger the
 * company exists. Tenancy rule: another tenant's company is a 404, never a 403. Each guard now
 * answers 404 "Company not found", byte-identical to a random-UUID company. Only actors that get
 * past the central role policy without a membership reach these guards: an NR firm_admin on an NR
 * client it is not assigned to, and a platform admin (isAdmin) on a company it is not a member of.
 * By-id routes answer their own "<thing> not found" 404 for another tenant's row.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

interface Call {
  label: string;
  method: "get" | "post" | "patch" | "put" | "delete";
  path: (companyId: string) => string;
  body?: (companyId: string) => unknown;
}

const CALLS: Call[] = [
  // fixed-assets.routes.ts
  {
    label: "fixed asset list",
    method: "get",
    path: (c) => `/api/companies/${c}/fixed-assets`,
  },
  {
    label: "fixed asset summary",
    method: "get",
    path: (c) => `/api/companies/${c}/fixed-assets/summary`,
  },
  {
    label: "fixed asset classes",
    method: "get",
    path: (c) => `/api/companies/${c}/fixed-asset-classes`,
  },
  {
    label: "run depreciation",
    method: "post",
    path: (c) => `/api/companies/${c}/fixed-assets/run-depreciation`,
    body: () => ({ month: 1, year: 2020 }),
  },
  // reconciliation-rules.routes.ts
  {
    label: "reconciliation rules list",
    method: "get",
    path: (c) => `/api/companies/${c}/reconciliation-rules`,
  },
  // cost-centers.routes.ts
  { label: "cost centers list", method: "get", path: (c) => `/api/companies/${c}/cost-centers` },
  {
    label: "cost centers summary",
    method: "get",
    path: (c) => `/api/companies/${c}/cost-centers/summary`,
  },
  {
    label: "cost center report",
    method: "get",
    path: (c) => `/api/companies/${c}/cost-centers/${randomUUID()}/report`,
  },
  // recurring-invoices.routes.ts
  {
    label: "recurring invoices list",
    method: "get",
    path: (c) => `/api/companies/${c}/recurring-invoices`,
  },
  {
    label: "recurring invoice create",
    method: "post",
    path: (c) => `/api/companies/${c}/recurring-invoices`,
    body: () => ({
      customerName: "Acme",
      frequency: "monthly",
      startDate: "2030-01-01",
      lines: [{ description: "Retainer", quantity: 1, unitPrice: 100 }],
    }),
  },
  // purchase-orders.routes.ts
  {
    label: "purchase orders list",
    method: "get",
    path: (c) => `/api/companies/${c}/purchase-orders`,
  },
  {
    label: "purchase order create",
    method: "post",
    path: (c) => `/api/companies/${c}/purchase-orders`,
    body: () => ({
      vendorName: "Vendor",
      date: "2030-01-01",
      lines: [{ description: "Paper", quantity: 1, unitPrice: 10 }],
    }),
  },
  // invoice-share.routes.ts
  {
    label: "invoice send-email",
    method: "post",
    path: (c) => `/api/companies/${c}/invoices/${randomUUID()}/send-email`,
    body: () => ({ to: "customer@example.com" }),
  },
  {
    label: "invoice send-reminder",
    method: "post",
    path: (c) => `/api/companies/${c}/invoices/${randomUUID()}/send-reminder`,
    body: () => ({ to: "customer@example.com" }),
  },
  // journal.routes.ts
  { label: "journal list", method: "get", path: (c) => `/api/companies/${c}/journal` },
  {
    label: "journal settings get",
    method: "get",
    path: (c) => `/api/companies/${c}/journal/settings`,
  },
  {
    label: "journal settings put",
    method: "put",
    path: (c) => `/api/companies/${c}/journal/settings`,
    body: () => ({ manualApprovalThreshold: null }),
  },
  {
    label: "journal templates list",
    method: "get",
    path: (c) => `/api/companies/${c}/journal-templates`,
  },
];

type Actor = "firm_admin" | "platform_admin";

async function makeStranger(kind: Actor): Promise<Tenant> {
  return kind === "firm_admin"
    ? h.createSecondTenant({ firmRole: "firm_admin" })
    : h.createSecondTenant({ isAdmin: true });
}

function stripRequestId(body: Record<string, unknown>) {
  const { requestId: _requestId, ...rest } = body;
  return rest;
}

describe.each<Actor>(["firm_admin", "platform_admin"])(
  "T-179f: %s that cannot reach the company gets the missing-company 404",
  (kind) => {
    it.each(CALLS)("$label", async (c) => {
      // An NR client company: the unassigned firm_admin passes the central policy but is not
      // assigned to it, so only the in-route guard stands between it and the data.
      const owner: Tenant = await h.createTenant({ companyColumns: { company_type: "client" } });
      const stranger = await makeStranger(kind);

      const missingId = randomUUID();
      const missing = await stranger.as[c.method](c.path(missingId), c.body?.(missingId));
      expect(missing.status, `${c.label} missing: ${missing.text}`).toBe(404);
      expect(missing.body.message).toBe("Company not found");

      const foreign = await stranger.as[c.method](
        c.path(owner.company.id),
        c.body?.(owner.company.id)
      );
      expect(foreign.status, `${c.label} foreign: ${foreign.text}`).toBe(404);
      expect(stripRequestId(foreign.body)).toEqual(stripRequestId(missing.body));
      expect(foreign.text).not.toContain(owner.company.id);

      // The owner (a member) is not refused as a stranger.
      const own = await owner.as[c.method](c.path(owner.company.id), c.body?.(owner.company.id));
      expect(own.body?.message, `${c.label} owner: ${own.status} ${own.text}`).not.toBe(
        "Company not found"
      );
      expect(own.body?.code).not.toBe("COMPANY_ACCESS_DENIED");
      expect(own.body?.code).not.toBe("ACCESS_DENIED");
    });
  }
);

describe("T-179f: by-id routes do not tell a stranger another tenant's row exists", () => {
  it("fixed asset and cost centre ids answer the same 404 as a missing id", async () => {
    const owner: Tenant = await h.createTenant({ companyColumns: { company_type: "client" } });
    const stranger = await makeStranger("firm_admin");

    const cc = await owner.as.post(`/api/companies/${owner.company.id}/cost-centers`, {
      code: "CC1",
      name: "Cost centre one",
    });
    expect(cc.status, cc.text).toBeLessThan(300);

    const ownCc = await owner.as.get(`/api/cost-centers/${cc.body.id}`);
    expect(ownCc.status, ownCc.text).toBe(200);
    const missingCc = await stranger.as.get(`/api/cost-centers/${randomUUID()}`);
    const foreignCc = await stranger.as.get(`/api/cost-centers/${cc.body.id}`);
    expect(missingCc.status).toBe(404);
    expect(foreignCc.status, foreignCc.text).toBe(404);
    expect(foreignCc.body.message).toBe("Not found");
    expect(stripRequestId(foreignCc.body)).toEqual(stripRequestId(missingCc.body));

    // A cost centre of another company under a company the caller reaches is also a plain 404.
    const mine: Tenant = await h.createTenant({ companyColumns: { company_type: "client" } });
    const crossCompany = await mine.as.get(
      `/api/companies/${mine.company.id}/cost-centers/${cc.body.id}/report`
    );
    expect(crossCompany.status, crossCompany.text).toBe(404);
    expect(crossCompany.body.message).toBe("Cost center not found");
  });

  it("another tenant's fixed asset id is the missing-asset 404", async () => {
    const owner: Tenant = await h.createTenant({ companyColumns: { company_type: "client" } });
    const stranger = await makeStranger("firm_admin");
    const [row] = await h.sql<{ id: string }>(
      `INSERT INTO fixed_assets (company_id, asset_name, asset_number, category, purchase_date, purchase_cost, useful_life_years, status)
       VALUES ($1, 'Laptop', 'FA-T179F', 'it_equipment', '2025-01-01', 1000, 3, 'active') RETURNING id`,
      [owner.company.id]
    );
    const ownGet = await owner.as.get(`/api/fixed-assets/${row.id}`);
    expect(ownGet.status, ownGet.text).toBe(200);
    const missing = await stranger.as.get(`/api/fixed-assets/${randomUUID()}`);
    const foreign = await stranger.as.get(`/api/fixed-assets/${row.id}`);
    expect(missing.status).toBe(404);
    expect(foreign.status, foreign.text).toBe(404);
    expect(foreign.body.message).toBe("Not found");
    expect(stripRequestId(foreign.body)).toEqual(stripRequestId(missing.body));
  });
});
