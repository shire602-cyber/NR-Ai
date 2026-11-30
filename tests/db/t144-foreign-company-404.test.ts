/**
 * T-144: the in-route company guards answered 403 "Access denied" for a company the caller cannot
 * reach, which tells a stranger the company exists. Tenancy rule: another tenant's row is a 404,
 * never a 403. Each guard now answers 404 "Company not found", byte-identical to a missing company.
 * This applies only to actors who get past the central role policy without a membership (platform
 * admins and NR firm staff); ordinary non-members are decided by the central policy until T-156.
 * A member who lacks the role permission keeps 403.
 *
 * Guards covered: assertCompanyAccess (bill-pay, vendors), assertReportAccess (cashflow),
 * companyParam (portal invitations) and requireScopedCompanyPermission (team).
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

type Call = { label: string; path: (companyId: string) => string };

const CALLS: Call[] = [
  { label: "bill-pay list (assertCompanyAccess)", path: (c) => `/api/companies/${c}/bills` },
  { label: "vendors list (assertCompanyAccess)", path: (c) => `/api/companies/${c}/vendors` },
  {
    label: "cashflow forecast (assertReportAccess)",
    path: (c) => `/api/companies/${c}/cashflow/forecast`,
  },
  {
    label: "portal summary (companyParam)",
    path: (c) => `/api/companies/${c}/portal-access/summary`,
  },
  {
    label: "team invitations (requireScopedCompanyPermission)",
    path: (c) => `/api/companies/${c}/team/invitations`,
  },
];

describe("T-144 a foreign company answers 404 in the in-route guards", () => {
  it.each(CALLS)(
    "$label: user of company B gets the missing-company 404 on company A",
    async (c) => {
      const a: Tenant = await h.createTenant();
      // The central role policy lets platform admins and NR firm staff past its own membership check,
      // so an unassigned firm_admin is the actor that reaches the in-route guards.
      const b: Tenant = await h.createSecondTenant({ firmRole: "firm_admin" });
      const missing = await b.as.get(c.path(randomUUID()));
      expect(missing.status, `${c.label} missing: ${missing.text}`).toBe(404);
      expect(missing.body.message).toBe("Company not found");

      const foreign = await b.as.get(c.path(a.company.id));
      expect(foreign.status, `${c.label} foreign: ${foreign.text}`).toBe(404);
      const { requestId: _f, ...foreignBody } = foreign.body;
      const { requestId: _m, ...missingBody } = missing.body;
      expect(foreignBody).toEqual(missingBody);
      expect(foreign.text).not.toContain(a.company.id);

      // The owner still gets through.
      const own = await a.as.get(c.path(a.company.id));
      expect(own.status, own.text).toBeLessThan(300);
    }
  );

  it("unassigned NR firm staff on an NR client get the in-route 403, a foreign company 404", async () => {
    // firm_admin bypasses the central policy, so the in-route guard (assertScopedCompanyPermission
    // via requireScopedCompanyPermission) decides. The central deny would send details.permissions.
    const client: Tenant = await h.createTenant({ companyColumns: { company_type: "client" } });
    const staff: Tenant = await h.createSecondTenant({ firmRole: "firm_admin" });
    const r = await staff.as.get(`/api/companies/${client.company.id}/team/invitations`);
    expect(r.status, r.text).toBe(403);
    expect(r.body.code).toBe("COMPANY_ACCESS_DENIED");
    expect(r.body.details.permission).toBe("team.manage");
    expect(r.body.details.permissions).toBeUndefined();

    const foreign: Tenant = await h.createTenant({ name: "Outsider" });
    const o = await staff.as.get(`/api/companies/${foreign.company.id}/team/invitations`);
    expect(o.status, o.text).toBe(404);
    expect(o.body.message).toBe("Company not found");
  });

  it("a member without the role permission keeps 403 (team.manage)", async () => {
    const viewer = await h.createTenant({ role: "viewer" });
    const r = await viewer.as.get(`/api/companies/${viewer.company.id}/team/invitations`);
    expect(r.status, r.text).toBe(403);
  });
});
