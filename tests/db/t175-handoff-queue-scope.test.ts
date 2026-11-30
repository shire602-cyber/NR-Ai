/**
 * T-175: GET /api/firm/value-ops/handoff-requests is scoped like firm-analytics
 * (getAccessibleCompanyIds): an unassigned preparer no longer reads other clients' request text.
 *
 * Role matrix: every branch hides soft-deleted companies. firm_owner sees every client of the
 * firm; firm_admin, preparer and reviewer see only assigned clients (firm.clients.all is
 * firm_owner only). Customer companies (no firm link in force, so former clients too) are an NR
 * inbox for firm_owner, firm_admin and platform admin, never preparer or reviewer. Another firm's
 * client is hidden from firm staff; a platform admin sees every live company. A customer is
 * refused (403).
 */
import { expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function client(owner: Tenant, name: string): Promise<string> {
  const r = await owner.as.post("/api/firm/clients", { name });
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
}

async function request(companyId: string, message: string) {
  await h.sql(
    `INSERT INTO user_feedback (company_id, feedback_type, category, title, message)
     VALUES ($1, 'support', 'najma_handoff', 'Ask Najma', $2)`,
    [companyId, message]
  );
}

async function queue(t: Tenant): Promise<string[]> {
  const r = await t.as.get("/api/firm/value-ops/handoff-requests");
  expect(r.status, r.text).toBe(200);
  return (r.body.items as Array<{ message: string }>).map((i) => i.message).sort();
}

let shared: ReturnType<typeof build> | null = null;
const setup = () => (shared ??= build());
async function build() {
  const owner = await h.createTenant({ name: "T175 Owner", firmRole: "firm_owner" });
  const a = await client(owner, "T175 Client A");
  const b = await client(owner, "T175 Client B");
  await request(a, "T175 secret for A");
  await request(b, "T175 secret for B");
  // A SaaS customer company (not any firm's client) asking NR for help, and another firm's client.
  const customer = await h.createTenant({ name: "T175 SaaS Customer" });
  await request(customer.company.id, "T175 customer ask");
  const foreignCo = await h.createTenant({ name: "T175 Foreign Client" });
  const [firm2] = await h.sql<{ id: string }>(
    `INSERT INTO firms (name, slug, status, is_nr) VALUES ('T175 Other Firm', 't175-other-' || substr(md5(random()::text), 1, 8), 'active', false) RETURNING id`
  );
  await h.sql(
    `INSERT INTO firm_client_links (firm_id, company_id, status) VALUES ($1, $2, 'active')`,
    [firm2.id, foreignCo.company.id]
  );
  const foreign = foreignCo.company.id;
  // Former clients: a revoked link and an active link whose window has ended. Both are
  // customers of NR again, so their requests go to the NR inbox.
  const revokedCo = await h.createTenant({ name: "T175 Revoked Client" });
  await h.sql(
    `INSERT INTO firm_client_links (firm_id, company_id, status) VALUES ($1, $2, 'revoked')`,
    [firm2.id, revokedCo.company.id]
  );
  await request(revokedCo.company.id, "T175 revoked link ask");
  const expiredCo = await h.createTenant({ name: "T175 Expired Client" });
  await h.sql(
    `INSERT INTO firm_client_links (firm_id, company_id, status, ends_at)
     VALUES ($1, $2, 'active', now() - interval '1 day')`,
    [firm2.id, expiredCo.company.id]
  );
  await request(expiredCo.company.id, "T175 expired link ask");
  // company_type 'client' by direct update: a legacy NR client with no link row at all, and a
  // client whose links are all revoked.
  const legacyCo = await h.createTenant({ name: "T175 Legacy Client" });
  await h.sql(`UPDATE companies SET company_type = 'client' WHERE id = $1`, [legacyCo.company.id]);
  await request(legacyCo.company.id, "T175 legacy client ask");
  const revokedClientCo = await h.createTenant({ name: "T175 Revoked Typed Client" });
  await h.sql(`UPDATE companies SET company_type = 'client' WHERE id = $1`, [
    revokedClientCo.company.id,
  ]);
  await h.sql(
    `INSERT INTO firm_client_links (firm_id, company_id, status) VALUES ($1, $2, 'revoked')`,
    [firm2.id, revokedClientCo.company.id]
  );
  await request(revokedClientCo.company.id, "T175 revoked typed client ask");
  // A soft-deleted company and a firm's own company never appear.
  const deletedCo = await h.createTenant({ name: "T175 Deleted Co" });
  await request(deletedCo.company.id, "T175 deleted company ask");
  await h.sql(`UPDATE companies SET deleted_at = now() WHERE id = $1`, [deletedCo.company.id]);
  const firmCo = await h.createTenant({
    name: "T175 Firm Co",
    companyColumns: { company_type: "firm" },
  });
  await request(firmCo.company.id, "T175 firm company ask");
  await request(foreign, "T175 foreign firm client");
  const prep = await h.createTenant({ name: "T175 Prep" });
  await h.sql(`UPDATE users SET firm_role = 'preparer' WHERE id = $1`, [prep.user.id]);
  const asg = await owner.as.post(`/api/firm/clients/${a}/assign-staff`, {
    staffUserId: prep.user.id,
    action: "assign",
  });
  expect(asg.status, asg.text).toBe(200);
  return { owner, a, b, prep, customer };
}

it("T-175: an assigned preparer sees only their client's request", async () => {
  const { prep } = await setup();
  expect(await queue(prep)).toEqual(["T175 secret for A"]); // no customer inbox
});

it("T-175: an unassigned preparer sees nothing", async () => {
  await setup();
  const stranger = await h.createTenant({ name: "T175 Stranger" });
  await h.sql(`UPDATE users SET firm_role = 'preparer' WHERE id = $1`, [stranger.user.id]);
  expect(await queue(stranger)).toEqual([]);
});

it("T-175: firm_owner and a platform admin see all clients; firm_admin only assigned ones", async () => {
  const { owner, a } = await setup();
  const both = ["T175 secret for A", "T175 secret for B"];
  expect(await queue(owner)).toEqual(expect.arrayContaining(both));
  expect(await queue(owner)).not.toContain("T175 foreign firm client");
  const admin = await h.createTenant({ name: "T175 FAdmin", firmRole: "firm_admin" });
  const before = await queue(admin);
  expect(before).toContain("T175 customer ask");
  expect(before).not.toContain("T175 secret for A");
  expect(before).not.toContain("T175 secret for B");
  const asg = await owner.as.post(`/api/firm/clients/${a}/assign-staff`, {
    staffUserId: admin.user.id,
    action: "assign",
  });
  expect(asg.status, asg.text).toBe(200);
  const after = await queue(admin);
  expect(after).toContain("T175 customer ask");
  expect(after).toContain("T175 secret for A");
  expect(after).not.toContain("T175 secret for B");
  const platform = await h.createTenant({ name: "T175 Platform", isAdmin: true });
  expect(await queue(platform)).toEqual(expect.arrayContaining(both));
});

it("T-175: the customer inbox is visible to owner, admin and platform admin, not preparers", async () => {
  const { owner, prep } = await setup();
  const admin = await h.createTenant({ name: "T175 FAdmin2", firmRole: "firm_admin" });
  const platform = await h.createTenant({ name: "T175 Platform2", isAdmin: true });
  for (const t of [owner, admin, platform]) {
    expect(await queue(t)).toContain("T175 customer ask");
  }
  for (const t of [owner, admin]) {
    expect(await queue(t)).not.toContain("T175 foreign firm client");
  }
  expect(await queue(prep)).not.toContain("T175 customer ask");
});

it("T-175: former clients (revoked or out-of-window link) are customers again; deleted and firm companies are hidden", async () => {
  const { owner, prep } = await setup();
  const admin = await h.createTenant({ name: "T175 FAdmin3", firmRole: "firm_admin" });
  const platform = await h.createTenant({ name: "T175 Platform3", isAdmin: true });
  for (const t of [owner, admin, platform]) {
    const q = await queue(t);
    expect(q).toContain("T175 revoked link ask");
    expect(q).toContain("T175 expired link ask");
    expect(q).not.toContain("T175 deleted company ask");
  }
  for (const t of [owner, admin]) {
    expect(await queue(t)).not.toContain("T175 firm company ask");
  }
  const q = await queue(prep);
  expect(q).not.toContain("T175 revoked link ask");
  expect(q).not.toContain("T175 expired link ask");
});

it("T-175: a legacy NR client (no link row) is not in the customer inbox of an unassigned firm_admin", async () => {
  const { owner } = await setup();
  const admin = await h.createTenant({ name: "T175 FAdmin5", firmRole: "firm_admin" });
  expect(await queue(admin)).not.toContain("T175 legacy client ask");
  expect(await queue(owner)).toContain("T175 legacy client ask");
});

it("T-175: a client-type company whose links are all revoked is a customer again", async () => {
  const { owner, prep } = await setup();
  const admin = await h.createTenant({ name: "T175 FAdmin6", firmRole: "firm_admin" });
  expect(await queue(owner)).toContain("T175 revoked typed client ask");
  expect(await queue(admin)).toContain("T175 revoked typed client ask");
  expect(await queue(prep)).not.toContain("T175 revoked typed client ask");
});

it("T-175: a platform admin sees requests from every live company, including other firms' clients", async () => {
  await setup();
  const platform = await h.createTenant({ name: "T175 Platform4", isAdmin: true });
  const q = await queue(platform);
  expect(q).toContain("T175 foreign firm client");
  expect(q).toContain("T175 customer ask");
  expect(q).toContain("T175 secret for A");
});

it("T-175: a non-firm customer is refused", async () => {
  await setup();
  const customer = await h.createTenant({ name: "T175 Customer" });
  const r = await customer.as.get("/api/firm/value-ops/handoff-requests");
  expect(r.status).toBe(403);
});
