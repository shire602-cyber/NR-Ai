/**
 * T-130: routes gated only by requirePermission let a platform admin and every NR firm role through
 * with no company check. An unassigned firm_admin or a platform admin with no membership could read
 * a company's audit log and security policy, change its MFA policy, list its e-commerce
 * integrations, create a consolidation group on it, load a chart-of-accounts template into it and
 * write its onboarding progress. These routes now answer 404 (identical to a missing company)
 * unless storage.hasCompanyAccess allows the caller; members and assigned firm staff still pass.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

type Call = {
  label: string;
  method: "get" | "put" | "post";
  path: (companyId: string) => string;
  body?: unknown;
  /** Status a user with access gets. */
  ok: number;
};

const CALLS: Call[] = [
  {
    label: "audit-log list",
    method: "get",
    path: (c) => `/api/companies/${c}/audit-log`,
    ok: 200,
  },
  {
    label: "audit-log verify",
    method: "get",
    path: (c) => `/api/companies/${c}/audit-log/verify`,
    ok: 200,
  },
  {
    label: "audit-log export",
    method: "get",
    path: (c) => `/api/companies/${c}/audit-log/export?format=json`,
    ok: 200,
  },
  {
    label: "security policy GET",
    method: "get",
    path: (c) => `/api/companies/${c}/security/policy`,
    ok: 200,
  },
  {
    label: "security policy PUT",
    method: "put",
    path: (c) => `/api/companies/${c}/security/policy`,
    body: { requireMfa: "none" },
    ok: 200,
  },
  {
    label: "ecommerce integrations",
    method: "get",
    path: (c) => `/api/integrations/ecommerce?companyId=${c}`,
    ok: 200,
  },
  {
    label: "ecommerce transactions",
    method: "get",
    path: (c) => `/api/integrations/ecommerce/transactions?companyId=${c}`,
    ok: 200,
  },
  {
    label: "create company group",
    method: "post",
    path: (c) => `/api/companies/${c}/company-groups`,
    body: { name: "T130 Group" },
    ok: 201,
  },
  {
    label: "coa-template",
    method: "post",
    path: (c) => `/api/companies/${c}/onboarding/coa-template`,
    body: { templateId: "general" },
    ok: 200,
  },
  {
    label: "onboarding progress PUT",
    method: "put",
    path: (c) => `/api/companies/${c}/onboarding/progress`,
    body: { industry: "T130 industry" },
    ok: 200,
  },
];

function call(user: Tenant, c: Call, companyId: string) {
  const url = c.path(companyId);
  return c.method === "get" ? user.as.get(url) : user.as[c.method](url, c.body);
}

describe("T-130 company routes behind requirePermission alone are scoped to the caller's access", () => {
  it("404s an unassigned firm_admin and a platform admin, and leaves state untouched; members and assigned staff pass", async () => {
    const owner = await h.createTenant({ name: "T130Owner", firmRole: "firm_owner" });
    const created = await owner.as.post("/api/firm/clients", { name: "T130 Client LLC" });
    expect(created.status, created.text).toBe(201);
    const clientId = created.body.id as string;

    const unassigned = await h.createTenant({ name: "T130Fa", firmRole: "firm_admin" });
    const platformAdmin = await h.createTenant({ name: "T130Pa", isAdmin: true });
    const member = await h.createTenant({ name: "T130Member" });
    await h.sql("INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'admin')", [
      clientId,
      member.user.id,
    ]);
    const assigned = await h.createTenant({ name: "T130Fa2", firmRole: "firm_admin" });
    const assign = await owner.as.post(`/api/firm/clients/${clientId}/assign-staff`, {
      staffUserId: assigned.user.id,
      action: "assign",
    });
    expect(assign.status, assign.text).toBe(200);

    // The allowed firm users must reach the company through the firm-scope branch, not through a
    // membership row (client creation and staff assignment may grant one): drop any such row.
    for (const u of [assigned, owner]) {
      await h.sql("DELETE FROM company_users WHERE company_id = $1 AND user_id = $2", [
        clientId,
        u.user.id,
      ]);
      const rows = await h.sql(
        "SELECT 1 FROM company_users WHERE company_id = $1 AND user_id = $2",
        [clientId, u.user.id]
      );
      expect(rows, "firm user has no company_users row on the client").toHaveLength(0);
    }

    const countsSql = async () => ({
      groups: (await h.sql(`SELECT 1 FROM company_groups WHERE parent_company_id = $1`, [clientId]))
        .length,
      accounts: (await h.sql(`SELECT 1 FROM accounts WHERE company_id = $1`, [clientId])).length,
      progress: (
        await h.sql(`SELECT industry FROM company_onboarding_progress WHERE company_id = $1`, [
          clientId,
        ])
      ).length,
      policy: (
        await h.sql(`SELECT require_mfa FROM company_security_policies WHERE company_id = $1`, [
          clientId,
        ])
      ).length,
    });

    // Denied callers first: nothing they send may change state.
    const before = await countsSql();
    for (const [label, user] of [
      ["unassigned firm_admin", unassigned],
      ["platform admin without membership", platformAdmin],
    ] as const) {
      const leaked: string[] = [];
      for (const c of CALLS) {
        const r = await call(user, c, clientId);
        if (r.status !== 404 || r.text.includes(clientId)) leaked.push(`${c.label} -> ${r.status}`);
      }
      expect(leaked, `${label}: routes that did not answer 404`).toEqual([]);
      // The PUT must not have written the MFA policy (still no row / still "none").
      const policy = await h.sql<{ require_mfa: string }>(
        `SELECT require_mfa FROM company_security_policies WHERE company_id = $1`,
        [clientId]
      );
      expect(
        policy.every((p) => p.require_mfa === "none"),
        `${label} policy unchanged`
      ).toBe(true);
      expect(await countsSql(), `${label} left no rows behind`).toEqual(before);
    }
    // The PUT with a policy that would actually change the row is also refused.
    const tryPolicy = await unassigned.as.put(`/api/companies/${clientId}/security/policy`, {
      requireMfa: "owners_admins",
    });
    expect(tryPolicy.status, tryPolicy.text).toBe(404);
    const policyRow = await h.sql<{ require_mfa: string }>(
      `SELECT require_mfa FROM company_security_policies WHERE company_id = $1`,
      [clientId]
    );
    expect(policyRow.every((p) => p.require_mfa === "none")).toBe(true);

    // A missing company answers exactly like a foreign one.
    for (const c of CALLS) {
      const foreign = await call(unassigned, c, clientId);
      // (A malformed id is answered 400 by the global policy before route code, for path and query.)
      for (const id of [randomUUID()]) {
        const missing = await call(unassigned, c, id);
        expect(missing.status, `${c.label} ${id}`).toBe(404);
        expect({ ...missing.body, requestId: undefined }).toEqual({
          ...foreign.body,
          requestId: undefined,
        });
      }
    }

    // A regular non-member is refused by the global company policy before route code (out of scope).
    const stranger = await h.createTenant({ name: "T130Stranger" });
    const refused = await stranger.as.get(`/api/companies/${clientId}/audit-log`);
    expect(refused.status).toBe(403);

    // Members with the right role and assigned firm staff are unaffected.
    for (const [label, user] of [
      ["admin member", member],
      ["assigned firm_admin", assigned],
      ["firm_owner", owner],
    ] as const) {
      for (const c of CALLS) {
        const r = await call(user, c, clientId);
        expect(r.status, `${label} ${c.label}: ${r.text.slice(0, 200)}`).toBe(c.ok);
      }
    }
  });
});
