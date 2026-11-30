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
import { generateSync } from "otplib";
import { freezeTime, useHarness, type Tenant } from "./harness";

const h = useHarness();
let restoreTime: (() => void) | null = null;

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

    // A regular non-member is answered 404 "Company not found" by the global policy (T-156).
    const stranger = await h.createTenant({ name: "T130Stranger" });
    const refused = await stranger.as.get(`/api/companies/${clientId}/audit-log`);
    expect(refused.status).toBe(404);
    expect(refused.body.message).toBe("Company not found");

    // The role check still runs after the guard: a viewer member is refused (403), not 404.
    const viewer = await h.createTenant({ name: "T130Viewer" });
    await h.sql("INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'viewer')", [
      clientId,
      viewer.user.id,
    ]);
    const viewerPut = await viewer.as.put(`/api/companies/${clientId}/security/policy`, {
      requireMfa: "none",
    });
    expect(viewerPut.status, viewerPut.text).toBe(403);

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

describe("T-130 e-commerce connect / sync / toggle / disconnect are scoped to the caller's access", () => {
  it("404s an unassigned firm_admin and a platform admin with no writes; assigned staff and members succeed", async () => {
    const { setEcommerceHttpClient } = await import("../../server/services/ecommerce");
    setEcommerceHttpClient(async (url) => {
      if (url.endsWith("/shop.json")) {
        return { status: 200, body: { shop: { name: "T130 Shop" } }, headers: {} };
      }
      return { status: 200, body: { orders: [] }, headers: {} };
    });
    try {
      const owner = await h.createTenant({ name: "T130EOwner", firmRole: "firm_owner" });
      const created = await owner.as.post("/api/firm/clients", { name: "T130 Shop Client LLC" });
      expect(created.status, created.text).toBe(201);
      const clientId = created.body.id as string;
      const unassigned = await h.createTenant({ name: "T130EFa", firmRole: "firm_admin" });
      const platformAdmin = await h.createTenant({ name: "T130EPa", isAdmin: true });
      const member = await h.createTenant({ name: "T130EMember" });
      await h.sql(
        "INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'admin')",
        [clientId, member.user.id]
      );
      const assigned = await h.createTenant({ name: "T130EFa2", firmRole: "firm_admin" });
      const assign = await owner.as.post(`/api/firm/clients/${clientId}/assign-staff`, {
        staffUserId: assigned.user.id,
        action: "assign",
      });
      expect(assign.status, assign.text).toBe(200);
      await h.sql("DELETE FROM company_users WHERE company_id = $1 AND user_id = $2", [
        clientId,
        assigned.user.id,
      ]);

      const [integ] = await h.sql<{ id: string }>(
        `INSERT INTO ecommerce_integrations (company_id, platform, is_active, shop_domain, access_token, connection_status)
         VALUES ($1, 'shopify', true, 't130.myshopify.com', 'shpat_valid', 'connected') RETURNING id`,
        [clientId]
      );
      const snapshot = async () => ({
        integrations: await h.sql(
          "SELECT id, is_active, access_token, connection_status, sync_status FROM ecommerce_integrations WHERE company_id = $1 ORDER BY id",
          [clientId]
        ),
        invoices: (await h.sql("SELECT 1 FROM invoices WHERE company_id = $1", [clientId])).length,
        txns: (
          await h.sql("SELECT 1 FROM ecommerce_transactions WHERE company_id = $1", [clientId])
        ).length,
      });
      const connectBody = {
        companyId: clientId,
        platform: "shopify",
        shopDomain: "t130-new",
        accessToken: "shpat_valid",
      };
      const base = `/api/integrations/ecommerce`;
      const attempts = async (user: Tenant) =>
        [
          ["connect", await user.as.post(`${base}/connect`, connectBody)],
          ["sync", await user.as.post(`${base}/${integ.id}/sync`)],
          ["toggle", await user.as.patch(`${base}/${integ.id}/toggle`, { isActive: false })],
          ["disconnect", await user.as.delete(`${base}/${integ.id}`)],
        ] as const;

      const before = await snapshot();
      for (const [label, user] of [
        ["unassigned firm_admin", unassigned],
        ["platform admin without membership", platformAdmin],
      ] as const) {
        const leaked = (await attempts(user))
          .filter(([, r]) => r.status !== 404)
          .map(([n, r]) => `${n} -> ${r.status}`);
        expect(leaked, `${label}: routes that did not answer 404`).toEqual([]);
        expect(await snapshot(), `${label} wrote nothing`).toEqual(before);
      }
      const foreign = await unassigned.as.post(`${base}/${integ.id}/sync`);
      const missing = await unassigned.as.post(`${base}/${randomUUID()}/sync`);
      expect({ ...missing.body, requestId: undefined }).toEqual({
        ...foreign.body,
        requestId: undefined,
      });

      for (const [label, user] of [
        ["assigned firm_admin", assigned],
        ["admin member", member],
      ] as const) {
        const c = await user.as.post(`${base}/connect`, connectBody);
        expect(c.status, `${label} connect: ${c.text}`).toBe(201);
        // Disconnect clears credentials, so each actor works on its own connected integration.
        const [own] = await h.sql<{ id: string }>(
          `INSERT INTO ecommerce_integrations (company_id, platform, is_active, shop_domain, access_token, connection_status)
           VALUES ($1, 'shopify', true, 't130-own.myshopify.com', 'shpat_valid', 'connected') RETURNING id`,
          [clientId]
        );
        const sy = await user.as.post(`${base}/${own.id}/sync`);
        expect(sy.status, `${label} sync: ${sy.text}`).toBe(200);
        const tg = await user.as.patch(`${base}/${own.id}/toggle`, { isActive: false });
        expect(tg.status, `${label} toggle: ${tg.text}`).toBe(200);
        const dc = await user.as.delete(`${base}/${own.id}`);
        expect(dc.status, `${label} disconnect: ${dc.text}`).toBe(200);
      }
    } finally {
      setEcommerceHttpClient(null);
    }
  });
});

describe("T-131 the MFA policy lock-out guard covers assigned firm staff with no membership row", () => {
  it("refuses to enforce a policy until the assigned firm_admin has MFA themselves", async () => {
    const owner = await h.createTenant({ name: "T131Owner", firmRole: "firm_owner" });
    const created = await owner.as.post("/api/firm/clients", { name: "T131 Client LLC" });
    expect(created.status, created.text).toBe(201);
    const clientId = created.body.id as string;
    const assigned = await h.createTenant({ name: "T131Fa", firmRole: "firm_admin" });
    const assign = await owner.as.post(`/api/firm/clients/${clientId}/assign-staff`, {
      staffUserId: assigned.user.id,
      action: "assign",
    });
    expect(assign.status, assign.text).toBe(200);
    await h.sql("DELETE FROM company_users WHERE company_id = $1 AND user_id = $2", [
      clientId,
      assigned.user.id,
    ]);
    const rows = await h.sql("SELECT 1 FROM company_users WHERE company_id = $1 AND user_id = $2", [
      clientId,
      assigned.user.id,
    ]);
    expect(rows, "assigned staff reach the company through the firm scope only").toHaveLength(0);

    for (const requireMfa of ["owners_admins", "all"]) {
      const r = await assigned.as.put(`/api/companies/${clientId}/security/policy`, {
        requireMfa,
      });
      expect(r.status, r.text).toBe(409);
      expect(r.body.code).toBe("MFA_ENROLL_FIRST");
    }
    const policy = await h.sql<{ require_mfa: string }>(
      `SELECT require_mfa FROM company_security_policies WHERE company_id = $1`,
      [clientId]
    );
    expect(policy.every((p) => p.require_mfa === "none")).toBe(true);

    // Turning the policy off is never a lock-out.
    const off = await assigned.as.put(`/api/companies/${clientId}/security/policy`, {
      requireMfa: "none",
    });
    expect(off.status, off.text).toBe(200);

    // Positive case: once the assigned staff member has MFA enabled, the lock-out guard passes.
    // Real enrolment and step-up (the policy change also needs a fresh MFA step-up).
    const base = Date.now();
    const totp = (secret: string, steps: number) => {
      restoreTime?.();
      const at = base + steps * 30_000;
      restoreTime = freezeTime(at);
      return generateSync({ secret, epoch: Math.floor(at / 1000) });
    };
    let on: Awaited<ReturnType<typeof assigned.as.put>>;
    try {
      const start = await assigned.as.post("/api/auth/mfa/enroll", {});
      expect(start.status, start.text).toBe(200);
      const secret = start.body.secret as string;
      const confirm = await assigned.as.post("/api/auth/mfa/enroll/confirm", {
        code: totp(secret, 0),
      });
      expect(confirm.status, confirm.text).toBe(200);
      const stepUp = await assigned.as.post("/api/auth/mfa/step-up", { code: totp(secret, 1) });
      expect(stepUp.status, stepUp.text).toBe(200);
      const fresh = h.client(stepUp.body.token);
      on = await fresh.put(`/api/companies/${clientId}/security/policy`, {
        requireMfa: "all",
      });
    } finally {
      restoreTime?.();
      restoreTime = null;
    }
    expect(on.status, on.text).toBe(200);
    expect(on.body.requireMfa).toBe("all");
  });
});
