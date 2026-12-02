/**
 * T-234: permission matrix for the GET routes of server/routes/firm-bulk.routes.ts.
 *
 * The file has exactly one read route, GET /api/firm/bulk/bank-import-status. Its policy:
 *  - requireFirmAccess() (router level): NR firm staff and platform admins pass; any other user 403
 *    (FIRM_ACCESS_REQUIRED for a customer, NR_FIRM_ONLY for staff of an external practice while
 *    FIRM_EXTERNAL_PRACTICES is off); no token is 401.
 *  - No requireFirmPermission on the GET: every firm role holds firm.clients.read and read methods
 *    are exempt from the FIRM_READ_ONLY check, so a firm viewer gets 200 by policy (not 403).
 *  - Scope: firm_owner sees every client of the firm (firm.clients.all); other roles only the
 *    clients they are assigned to; a company outside the firm is never listed.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

// A client linked to an external practice is the "outside the firm" company.
process.env.FIRM_EXTERNAL_PRACTICES = "true";

const h = useHarness();

const ROUTE = "/api/firm/bulk/bank-import-status";

type Row = { companyId: string; companyName: string };
const idsOf = (rows: Row[]) => rows.map((r) => r.companyId).sort();

async function setFirmRole(t: Tenant, role: string) {
  await h.sql("UPDATE users SET firm_role = $1 WHERE id = $2", [role, t.user.id]);
}

async function nrClient(owner: Tenant, name: string) {
  const r = await owner.as.post("/api/firm/clients", { name });
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
}

async function build() {
  const owner = await h.createTenant({ name: "T234 owner", firmRole: "firm_owner" });
  const assigned = await nrClient(owner, "T234 Assigned LLC");
  const unassigned = await nrClient(owner, "T234 Unassigned LLC");

  const staff: Record<string, Tenant> = {};
  for (const role of ["firm_admin", "preparer", "reviewer", "viewer"]) {
    const t = await h.createTenant({ name: `T234 ${role}` });
    await setFirmRole(t, role);
    staff[role] = t;
    const r = await owner.as.post(`/api/firm/clients/${assigned}/assign-staff`, {
      staffUserId: t.user.id,
      action: "assign",
    });
    expect(r.status, r.text).toBe(200);
  }

  // A different practice (its own firms row, member and active client link) with one client.
  const extOwner = await h.createTenant({ name: "T234 ext owner", emailVerified: true });
  const [firm] = await h.sql<{ id: string }>(
    `INSERT INTO firms (name, slug, status, is_nr) VALUES ('T234 External', $1, 'active', false) RETURNING id`,
    [`t234-ext-${extOwner.user.id.slice(0, 8)}`]
  );
  await h.sql(`INSERT INTO firm_members (firm_id, user_id, role) VALUES ($1, $2, 'firm_owner')`, [
    firm.id,
    extOwner.user.id,
  ]);
  const extClient = await h.createTenant({ name: "T234 ext client" });
  const sent = await extOwner.as.post("/api/firm/client-links", { inviteeEmail: extClient.email });
  expect(sent.status, sent.text).toBe(201);
  const accepted = await extClient.as.post(`/api/firm-invitations/${sent.body.link.id}/accept`, {
    companyId: extClient.company.id,
  });
  expect(accepted.status, accepted.text).toBe(200);

  return { owner, staff, assigned, unassigned, extOwner, extClient, firmId: firm.id };
}

let cached: ReturnType<typeof build> | undefined;
/** One fixture for the file (a database per file, not per test). */
const setup = () => (cached ??= build());

describe("T-234 GET /api/firm/bulk/bank-import-status permissions", () => {
  it("firm_owner gets 200 with every NR client and nothing outside the firm", async () => {
    const s = await setup();
    const r = await s.owner.as.get(ROUTE);
    expect(r.status, r.text).toBe(200);
    const ids = idsOf(r.body);
    expect(ids).toContain(s.assigned);
    expect(ids).toContain(s.unassigned);
    expect(ids).not.toContain(s.extClient.company.id);
    expect(ids).not.toContain(s.extOwner.company.id);
  });

  it.each(["firm_admin", "preparer", "reviewer", "viewer"])(
    "%s gets 200 (no permission gate on the read) and sees only the assigned client",
    async (role) => {
      const s = await setup();
      const r = await s.staff[role].as.get(ROUTE);
      expect(r.status, r.text).toBe(200);
      const ids = idsOf(r.body);
      expect(ids).toContain(s.assigned);
      expect(ids).not.toContain(s.unassigned);
      expect(ids).not.toContain(s.extClient.company.id);
    }
  );

  it("an unassigned firm viewer gets 200 and an empty list", async () => {
    const lone = await h.createTenant({ name: "T234 lone viewer" });
    await setFirmRole(lone, "viewer");
    const r = await lone.as.get(ROUTE);
    expect(r.status, r.text).toBe(200);
    expect(r.body).toEqual([]);
  });

  it("a non-firm customer user gets 403 FIRM_ACCESS_REQUIRED", async () => {
    const customer = await h.createTenant({ name: "T234 customer" });
    const r = await customer.as.get(ROUTE);
    expect(r.status, r.text).toBe(403);
    expect(r.body.code).toBe("FIRM_ACCESS_REQUIRED");
  });

  it("an unauthenticated request gets 401", async () => {
    const anon = await h.client(null).get(ROUTE);
    expect(anon.status, anon.text).toBe(401);
    const bad = await h.client("not-a-real-jwt").get(ROUTE);
    expect(bad.status, bad.text).toBe(401);
  });

  it("an external practice owner sees only its own client, never an NR client", async () => {
    const s = await setup();
    const r = await s.extOwner.as.get(ROUTE);
    expect(r.status, r.text).toBe(200);
    const ids = idsOf(r.body);
    expect(ids).toEqual([s.extClient.company.id]);
  });
});
