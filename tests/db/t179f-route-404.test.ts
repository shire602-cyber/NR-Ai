/**
 * T-179 batch 6: the in-route company guards of fixed-assets, reconciliation-rules, cost-centers,
 * recurring-invoices, purchase-orders, invoice-share (send-email / send-reminder) and journal
 * answered 403 "Access denied" for a company the caller cannot reach, which tells a stranger the
 * company exists. Tenancy rule: another tenant's company is a 404, never a 403. Each guard now
 * answers 404 "Company not found", byte-identical to a random-UUID company. Only actors that get
 * past the central role policy without a membership reach these guards: an NR firm_admin on an NR
 * client it is not assigned to, and a platform admin (isAdmin) on a company it is not a member of.
 * By-id routes answer the generic NOT_FOUND "Not found" (the central policy's answer for a
 * missing row id) for another tenant's row, so a stranger cannot tell it from a missing id.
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

interface ByIdCase {
  label: string;
  method: "get" | "patch" | "put";
  path: (id: string) => string;
  body?: unknown;
  /** Creates the owner's row and returns its id. */
  make: (owner: Tenant) => Promise<string>;
}

const BY_ID: ByIdCase[] = [
  {
    label: "fixed asset",
    method: "get",
    path: (id) => `/api/fixed-assets/${id}`,
    make: async (owner) => {
      const [row] = await h.sql<{ id: string }>(
        `INSERT INTO fixed_assets (company_id, asset_name, asset_number, category, purchase_date, purchase_cost, useful_life_years, status)
         VALUES ($1, 'Laptop', 'FA-T179F', 'it_equipment', '2025-01-01', 1000, 3, 'active') RETURNING id`,
        [owner.company.id]
      );
      return row.id;
    },
  },
  {
    label: "cost centre",
    method: "get",
    path: (id) => `/api/cost-centers/${id}`,
    make: async (owner) => {
      const cc = await owner.as.post(`/api/companies/${owner.company.id}/cost-centers`, {
        code: "CC1",
        name: "Cost centre one",
      });
      expect(cc.status, cc.text).toBeLessThan(300);
      return cc.body.id as string;
    },
  },
  {
    label: "purchase order",
    method: "get",
    path: (id) => `/api/purchase-orders/${id}`,
    make: async (owner) => {
      const po = await owner.as.post(`/api/companies/${owner.company.id}/purchase-orders`, {
        vendorName: "Vendor",
        date: "2030-01-01",
        lines: [{ description: "Paper", quantity: 1, unitPrice: 10 }],
      });
      expect(po.status, po.text).toBeLessThan(300);
      return po.body.id as string;
    },
  },
  {
    label: "reconciliation rule",
    method: "put",
    path: (id) => `/api/reconciliation-rules/${id}`,
    body: { name: "Renamed" },
    make: async (owner) => {
      const accounts = await owner.as.get(`/api/companies/${owner.company.id}/accounts`);
      const expense = (accounts.body as { id: string; type: string }[]).find(
        (a) => a.type === "expense"
      );
      const rule = await owner.as.post(`/api/companies/${owner.company.id}/reconciliation-rules`, {
        name: "Carrefour",
        matchType: "contains",
        matchValue: "carrefour",
        accountId: expense!.id,
        vatTreatment: "standard",
      });
      expect(rule.status, rule.text).toBe(201);
      return rule.body.id as string;
    },
  },
  {
    label: "journal template",
    method: "patch",
    path: (id) => `/api/journal-templates/${id}`,
    body: { name: "Renamed" },
    make: async (owner) => {
      const accts = await h.sql<{ id: string }>(
        `SELECT id FROM accounts WHERE company_id = $1 ORDER BY code LIMIT 2`,
        [owner.company.id]
      );
      const lines = [
        { accountId: accts[0].id, debit: "10.00" },
        { accountId: accts[1].id, credit: "10.00" },
      ];
      const [row] = await h.sql<{ id: string }>(
        `INSERT INTO journal_templates (company_id, name, lines, frequency, created_by)
         VALUES ($1, 'Rent', $2::jsonb, 'none', $3) RETURNING id`,
        [owner.company.id, JSON.stringify(lines), owner.user.id]
      );
      return row.id;
    },
  },
];

describe.each<Actor>(["firm_admin", "platform_admin"])(
  "T-179f: %s does not learn that another tenant's row exists (by-id routes)",
  (kind) => {
    it.each(BY_ID)("$label", async (c) => {
      const owner: Tenant = await h.createTenant({ companyColumns: { company_type: "client" } });
      const stranger = await makeStranger(kind);
      const id = await c.make(owner);

      // Owner control: the row is reachable for a member (never the generic not-found).
      const own = await owner.as[c.method](c.path(id), c.body);
      expect(own.status, `${c.label} owner: ${own.text}`).toBeLessThan(300);

      const missing = await stranger.as[c.method](c.path(randomUUID()), c.body);
      expect(missing.status, `${c.label} missing: ${missing.text}`).toBe(404);
      expect(missing.body.message).toBe("Not found");
      expect(missing.body.code).toBe("NOT_FOUND");

      const foreign = await stranger.as[c.method](c.path(id), c.body);
      expect(foreign.status, `${c.label} foreign: ${foreign.text}`).toBe(404);
      expect(stripRequestId(foreign.body)).toEqual(stripRequestId(missing.body));
    });
  }
);

describe("T-179f: cost-centre report of another company's centre", () => {
  it("is a plain 404 under a company the caller reaches", async () => {
    const owner: Tenant = await h.createTenant({ companyColumns: { company_type: "client" } });
    const cc = await owner.as.post(`/api/companies/${owner.company.id}/cost-centers`, {
      code: "CC2",
      name: "Cost centre two",
    });
    expect(cc.status, cc.text).toBeLessThan(300);
    const mine: Tenant = await h.createTenant({ companyColumns: { company_type: "client" } });
    const missing = await mine.as.get(
      `/api/companies/${mine.company.id}/cost-centers/${randomUUID()}/report`
    );
    const cross = await mine.as.get(
      `/api/companies/${mine.company.id}/cost-centers/${cc.body.id}/report`
    );
    expect(cross.status, cross.text).toBe(404);
    expect(cross.body.message).toBe("Cost center not found");
    expect(stripRequestId(cross.body)).toEqual(stripRequestId(missing.body));
  });
});
