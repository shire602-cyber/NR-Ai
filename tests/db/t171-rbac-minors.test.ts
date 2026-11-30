/**
 * T-171: follow-ups from the review of T-156/T-144 (strangers get 404).
 *
 *  1. requirePermission (route-level guard) is reached and asserted (RBAC report mode lets the
 *     central policy pass, so the route's own check decides).
 *  2. isFirmClientOf checks every active firm membership, not only the oldest.
 *  3. In-route guards use one rule for bypass actors: unreachable company is a 404, never a 403
 *     (invoices, sales receipts, expense claims via assertCompanyReachable).
 *  5. requireCompanyAccess answers 404 for a stranger in every RBAC_ENFORCE mode.
 */
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

const prevMode = process.env.RBAC_ENFORCE;
afterEach(() => {
  if (prevMode === undefined) delete process.env.RBAC_ENFORCE;
  else process.env.RBAC_ENFORCE = prevMode;
});

async function makeFirm(label: string): Promise<string> {
  const [firm] = await h.sql<{ id: string }>(
    "INSERT INTO firms (name, slug, status) VALUES ($1, $2, 'active') RETURNING id",
    [label, `t171-${randomUUID()}`]
  );
  return firm.id;
}

function stripBody(r: { body: Record<string, unknown> }) {
  const { requestId: _r, ...rest } = r.body;
  return rest;
}

describe("T-171 item 1: requirePermission is the guard that answers", () => {
  it("in report mode the central policy passes, and requirePermission still 404s a stranger and 403s a firm client", async () => {
    process.env.RBAC_ENFORCE = "report";
    const owner: Tenant = await h.createTenant({ name: "T171-1-Owner" });
    const stranger: Tenant = await h.createSecondTenant({ name: "T171-1-Stranger" });
    const url = `/api/companies/${owner.company.id}/team/invitations`;

    const missing = await stranger.as.get(url.replace(owner.company.id, randomUUID()));
    const foreign = await stranger.as.get(url);
    expect(foreign.status, foreign.text).toBe(404);
    expect(foreign.body.message).toBe("Company not found");
    expect(stripBody(foreign)).toEqual(stripBody(missing));

    // Firm staff of the owning firm: requirePermission's denyNonMember sends 403 with only
    // { companyId } in details. The central deny would carry details.permissions, and in report
    // mode the central policy never denies, so this body can only come from requirePermission.
    const firmId = await makeFirm("T171 Firm");
    await h.sql("INSERT INTO firm_members (firm_id, user_id, role) VALUES ($1, $2, 'reviewer')", [
      firmId,
      stranger.user.id,
    ]);
    await h.sql(
      "INSERT INTO firm_client_links (firm_id, company_id, status) VALUES ($1, $2, 'active')",
      [firmId, owner.company.id]
    );
    const linked = await stranger.as.get(url);
    expect(linked.status, linked.text).toBe(403);
    expect(linked.body.code).toBe("COMPANY_ACCESS_DENIED");
    expect(linked.body.details).toEqual({ companyId: owner.company.id });
  });
});

describe("T-171 item 2: a firm link through any active membership counts", () => {
  it("staff whose OLDER firm is unrelated still get 403 on a client of their newer firm", async () => {
    const owner: Tenant = await h.createTenant({ name: "T171-2-Owner" });
    const staff: Tenant = await h.createSecondTenant({ name: "T171-2-Staff" });
    const oldFirm = await makeFirm("T171 Old Firm");
    const newFirm = await makeFirm("T171 New Firm");
    await h.sql(
      "INSERT INTO firm_members (firm_id, user_id, role, created_at) VALUES ($1, $2, 'reviewer', now() - interval '2 days')",
      [oldFirm, staff.user.id]
    );
    await h.sql("INSERT INTO firm_members (firm_id, user_id, role) VALUES ($1, $2, 'reviewer')", [
      newFirm,
      staff.user.id,
    ]);
    await h.sql(
      "INSERT INTO firm_client_links (firm_id, company_id, status) VALUES ($1, $2, 'active')",
      [newFirm, owner.company.id]
    );
    const r = await staff.as.get(`/api/companies/${owner.company.id}/team/invitations`);
    expect(r.status, r.text).toBe(403);
    expect(r.body.code).toBe("COMPANY_ACCESS_DENIED");

    // A company linked to neither firm is still a plain 404.
    const other: Tenant = await h.createTenant({ name: "T171-2-Other" });
    const o = await staff.as.get(`/api/companies/${other.company.id}/team/invitations`);
    expect(o.status, o.text).toBe(404);
  });

  it.each([
    ["a suspended firm", "UPDATE firms SET status = 'suspended' WHERE id = $1"],
    [
      "a revoked link",
      "UPDATE firm_client_links SET status = 'revoked' WHERE firm_id = $1 AND status = 'active'",
    ],
  ])("%s does not count: the staff member still gets 404", async (_label, sqlText) => {
    const owner: Tenant = await h.createTenant({ name: "T171-2n-Owner" });
    const staff: Tenant = await h.createSecondTenant({ name: "T171-2n-Staff" });
    const oldFirm = await makeFirm("T171 Neg Old");
    const newFirm = await makeFirm("T171 Neg New");
    await h.sql(
      "INSERT INTO firm_members (firm_id, user_id, role, created_at) VALUES ($1, $2, 'reviewer', now() - interval '2 days')",
      [oldFirm, staff.user.id]
    );
    await h.sql("INSERT INTO firm_members (firm_id, user_id, role) VALUES ($1, $2, 'reviewer')", [
      newFirm,
      staff.user.id,
    ]);
    await h.sql(
      "INSERT INTO firm_client_links (firm_id, company_id, status) VALUES ($1, $2, 'active')",
      [newFirm, owner.company.id]
    );
    await h.sql(sqlText, [newFirm]);
    const r = await staff.as.get(`/api/companies/${owner.company.id}/team/invitations`);
    expect(r.status, r.text).toBe(404);
    expect(r.body.message).toBe("Company not found");
  });
});

describe("T-171 item 3: in-route guards answer 404 to a bypass actor who cannot reach the company", () => {
  const PATHS: Array<[string, (c: string) => string]> = [
    ["invoices list (assertCompanyReachable)", (c) => `/api/companies/${c}/invoices`],
    [
      "sales receipts open invoices (assertCompanyReachable)",
      (c) => `/api/companies/${c}/receive-payments/open-invoices`,
    ],
    ["expense claims list (assertCompanyReachable)", (c) => `/api/companies/${c}/expense-claims`],
  ];

  it.each(PATHS)("%s: unassigned NR firm_admin on an NR client gets 404", async (_l, path) => {
    const client: Tenant = await h.createTenant({ companyColumns: { company_type: "client" } });
    const staff: Tenant = await h.createSecondTenant({ firmRole: "firm_admin" });
    const missing = await staff.as.get(path(randomUUID()));
    const r = await staff.as.get(path(client.company.id));
    expect(r.status, r.text).toBe(404);
    expect(r.body.message).toBe("Company not found");
    expect(stripBody(r)).toEqual(stripBody(missing));
    expect(r.text).not.toContain(client.company.id);
  });
});

describe("T-171 item 5: requireCompanyAccess is 404 for a stranger in every RBAC mode", () => {
  it.each(["enforce", "report", "off"])("RBAC_ENFORCE=%s", async (mode) => {
    process.env.RBAC_ENFORCE = mode;
    const owner: Tenant = await h.createTenant({ name: `T171-5-Owner-${mode}` });
    const stranger: Tenant = await h.createSecondTenant({ name: `T171-5-Stranger-${mode}` });
    const url = (c: string) => `/api/companies/${c}/exchange-rates`;
    const missing = await stranger.as.get(url(randomUUID()));
    const r = await stranger.as.get(url(owner.company.id));
    expect(r.status, r.text).toBe(404);
    expect(r.body.message).toBe("Company not found");
    expect(stripBody(r)).toEqual(stripBody(missing));

    const own = await owner.as.get(url(owner.company.id));
    expect(own.status, own.text).toBeLessThan(300);
  });
});
