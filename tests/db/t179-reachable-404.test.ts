/**
 * T-179 (batch 1): in-route company guards answer 404 "Company not found", never 403, for a company
 * the caller cannot reach. Actors who get past the central role policy without a membership (NR firm
 * staff who are not assigned to the client, platform admins) used to receive 403 COMPANY_ACCESS_DENIED
 * from the handler, which tells them the company exists. The body must equal the missing-company body.
 *
 * Converted: accounts, contacts, bank, bank-statements, receipts routes. A role or permission denial
 * keeps 403 (covered in t144-foreign-company-404.test.ts).
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

type Call = {
  label: string;
  method: "get" | "post";
  path: (companyId: string) => string;
  body?: Record<string, unknown>;
};

const CALLS: Call[] = [
  { label: "accounts list", method: "get", path: (c) => `/api/companies/${c}/accounts` },
  { label: "tax rates", method: "get", path: (c) => `/api/companies/${c}/tax-rates` },
  {
    label: "accounts create",
    method: "post",
    path: (c) => `/api/companies/${c}/accounts`,
    body: { code: "7777", nameEn: "T179 account", type: "expense" },
  },
  {
    label: "contacts list",
    method: "get",
    path: (c) => `/api/companies/${c}/customer-contacts`,
  },
  {
    label: "contacts create",
    method: "post",
    path: (c) => `/api/companies/${c}/customer-contacts`,
    body: { name: "T179 contact", isCustomer: true },
  },
  {
    label: "contacts import template",
    method: "get",
    path: (c) => `/api/companies/${c}/customer-contacts/import-template`,
  },
  {
    label: "contacts clear preview",
    method: "get",
    path: (c) => `/api/companies/${c}/customer-contacts/clear-preview`,
  },
  { label: "bank accounts", method: "get", path: (c) => `/api/companies/${c}/bank-accounts` },
  {
    label: "bank currency balances",
    method: "get",
    path: (c) => `/api/companies/${c}/bank-accounts/currency-balances`,
  },
  {
    label: "bank statement imports",
    method: "get",
    path: (c) => `/api/companies/${c}/bank-statements/imports`,
  },
  { label: "receipts list", method: "get", path: (c) => `/api/companies/${c}/receipts` },
];

async function call(t: Tenant, c: Call, companyId: string) {
  return c.method === "get" ? t.as.get(c.path(companyId)) : t.as.post(c.path(companyId), c.body);
}

describe("T-179 batch 1: unreachable company is a 404 in the in-route guards", () => {
  it.each(CALLS)("$label: unassigned NR firm_admin gets the missing-company 404", async (c) => {
    // company_type client => an NR client; an unassigned firm_admin passes the central policy but
    // hasCompanyAccess is false (firm_admin reaches assigned clients only).
    const client: Tenant = await h.createTenant({ companyColumns: { company_type: "client" } });
    const outsider: Tenant = await h.createTenant({ name: "T179Outside" });
    const staff: Tenant = await h.createSecondTenant({ firmRole: "firm_admin" });

    const missing = await call(staff, c, randomUUID());
    expect(missing.status, `${c.label} missing: ${missing.text}`).toBe(404);
    expect(missing.body.message).toBe("Company not found");
    const { requestId: _m, ...missingBody } = missing.body;

    for (const target of [client, outsider]) {
      const r = await call(staff, c, target.company.id);
      expect(r.status, `${c.label}: ${r.text}`).toBe(404);
      expect(r.body.code).not.toBe("COMPANY_ACCESS_DENIED");
      const { requestId: _r, ...body } = r.body;
      expect(body).toEqual(missingBody);
      expect(r.text).not.toContain(target.company.id);
    }

    // A member with access still succeeds.
    const own = await call(client, c, client.company.id);
    expect(own.status, `${c.label} own: ${own.text}`).toBeLessThan(300);
  });
});
