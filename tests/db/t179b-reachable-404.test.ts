/**
 * T-179 batch 2: the in-route company guards of companies, billing, invoice-templates,
 * credit-notes and quotes answered 403 "Access denied" for a company the caller cannot reach,
 * which tells a stranger the company exists. Tenancy rule: another tenant's company is a 404,
 * never a 403. Each guard is now `assertCompanyReachable`: 404 "Company not found", byte-identical
 * to a random-UUID company. Only actors that get past the central role policy without a
 * membership reach these guards: an NR firm_admin on an NR client it is not assigned to, and a
 * platform admin (isAdmin) on a company it is not a member of.
 *
 * By-id invoice-template routes (get, delete, set-default) answer "Invoice template not found",
 * byte-identical to a missing template id, so the id's existence is not revealed either.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

interface Call {
  label: string;
  method: "get" | "post" | "patch" | "put" | "delete";
  path: (companyId: string) => string;
  body?: unknown;
  /** Statuses a member with the right role may see (never the company-not-found 404). */
  member: number[];
}

const quoteBody = {
  customerName: "Gulf Retail LLC",
  date: "2026-03-01",
  lines: [{ description: "Fit-out", quantity: 1, unitPrice: 5000, vatRate: 0.05 }],
};

const CALLS: Call[] = [
  // companies.routes.ts
  { label: "company read", method: "get", path: (c) => `/api/companies/${c}`, member: [200] },
  {
    label: "company update (PATCH)",
    method: "patch",
    path: (c) => `/api/companies/${c}`,
    body: { name: "Renamed Co" },
    member: [200],
  },
  { label: "logo read", method: "get", path: (c) => `/api/companies/${c}/logo`, member: [404] },
  {
    label: "logo upload",
    method: "post",
    path: (c) => `/api/companies/${c}/logo`,
    body: { imageData: "data:image/png;base64,AAAA" },
    member: [400, 415, 422],
  },
  {
    label: "seed accounts",
    method: "post",
    path: (c) => `/api/companies/${c}/seed-accounts`,
    body: {},
    member: [201, 409],
  },
  {
    label: "onboarding complete",
    method: "post",
    path: (c) => `/api/companies/${c}/onboarding/complete`,
    body: {},
    member: [200],
  },
  // billing.routes.ts
  {
    label: "billing subscription",
    method: "get",
    path: (c) => `/api/companies/${c}/billing/subscription`,
    member: [200],
  },
  {
    label: "billing usage",
    method: "get",
    path: (c) => `/api/companies/${c}/billing/usage`,
    member: [200],
  },
  {
    label: "billing checkout",
    method: "post",
    path: (c) => `/api/companies/${c}/billing/checkout`,
    body: { planId: "starter", billingCycle: "monthly" },
    member: [200, 400, 404, 503],
  },
  {
    label: "billing portal",
    method: "post",
    path: (c) => `/api/companies/${c}/billing/portal`,
    body: {},
    member: [400, 503],
  },
  // invoice-templates.routes.ts
  {
    label: "invoice templates list",
    method: "get",
    path: (c) => `/api/companies/${c}/invoice-templates`,
    member: [200],
  },
  {
    label: "invoice template create",
    method: "post",
    path: (c) => `/api/companies/${c}/invoice-templates`,
    body: { name: "Plain" },
    member: [201],
  },
  // credit-notes.routes.ts
  {
    label: "credit notes list",
    method: "get",
    path: (c) => `/api/companies/${c}/credit-notes`,
    member: [200],
  },
  {
    label: "credit note create",
    method: "post",
    path: (c) => `/api/companies/${c}/credit-notes`,
    body: { invoiceId: "00000000-0000-4000-8000-000000000001" },
    member: [404],
  },
  // quotes.routes.ts
  { label: "quotes list", method: "get", path: (c) => `/api/companies/${c}/quotes`, member: [200] },
  {
    label: "quote create",
    method: "post",
    path: (c) => `/api/companies/${c}/quotes`,
    body: quoteBody,
    member: [201],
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
  "T-179b: %s that cannot reach the company gets the missing-company 404",
  (kind) => {
    it.each(CALLS)("$label", async (c) => {
      // An NR client company: the unassigned firm_admin passes the central policy but is not
      // assigned to it, so only the in-route guard stands between it and the data.
      const owner: Tenant = await h.createTenant({ companyColumns: { company_type: "client" } });
      const stranger = await makeStranger(kind);

      const missing = await stranger.as[c.method](c.path(randomUUID()), c.body);
      expect(missing.status, `${c.label} missing: ${missing.text}`).toBe(404);
      expect(missing.body.message).toBe("Company not found");

      const foreign = await stranger.as[c.method](c.path(owner.company.id), c.body);
      expect(foreign.status, `${c.label} foreign: ${foreign.text}`).toBe(404);
      expect(stripRequestId(foreign.body)).toEqual(stripRequestId(missing.body));
      expect(foreign.text).not.toContain(owner.company.id);

      // The owner (a member with the right role) is not refused.
      const own = await owner.as[c.method](c.path(owner.company.id), c.body);
      expect(c.member, `${c.label} owner: ${own.status} ${own.text}`).toContain(own.status);
      expect(own.body?.message).not.toBe("Company not found");
      expect(own.body?.code).not.toBe("COMPANY_ACCESS_DENIED");
    });
  }
);

describe("T-179b: by-id invoice template routes hide the template of an unreachable company", () => {
  it.each(["firm_admin", "platform_admin"] as const)(
    "%s gets the missing-template 404 on get, update, delete and set-default",
    async (kind) => {
      const owner: Tenant = await h.createTenant({ companyColumns: { company_type: "client" } });
      const stranger = await makeStranger(kind);
      const created = await owner.as.post(`/api/companies/${owner.company.id}/invoice-templates`, {
        name: "Mine",
      });
      expect(created.status, created.text).toBe(201);
      const id: string = created.body.id;

      const calls = [
        {
          label: "get",
          method: "get" as const,
          path: (t: string) => `/api/invoice-templates/${t}`,
        },
        {
          label: "update",
          method: "put" as const,
          path: (t: string) => `/api/invoice-templates/${t}`,
          body: { name: "Hijack" },
        },
        {
          label: "delete",
          method: "delete" as const,
          path: (t: string) => `/api/invoice-templates/${t}`,
        },
        {
          label: "set-default",
          method: "post" as const,
          path: (t: string) => `/api/invoice-templates/${t}/set-default`,
          body: {},
        },
      ];
      for (const c of calls) {
        const missing = await stranger.as[c.method](c.path(randomUUID()), c.body);
        expect(missing.status, `${c.label} missing: ${missing.text}`).toBe(404);
        const foreign = await stranger.as[c.method](c.path(id), c.body);
        expect(foreign.status, `${c.label} foreign: ${foreign.text}`).toBe(404);
        expect(stripRequestId(foreign.body)).toEqual(stripRequestId(missing.body));
        expect(foreign.text).not.toContain(owner.company.id);
      }

      // Nothing happened to the template, and its owner still reaches it.
      const own = await owner.as.get(`/api/invoice-templates/${id}`);
      expect(own.status, own.text).toBe(200);
      expect(own.body.name).toBe("Mine");
      const setDefault = await owner.as.post(`/api/invoice-templates/${id}/set-default`, {});
      expect(setDefault.status, setDefault.text).toBeLessThan(300);
    }
  );
});
