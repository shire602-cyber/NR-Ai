/**
 * T-175: GET /api/firm/value-ops/handoff-requests is scoped like firm-analytics
 * (getAccessibleCompanyIds): an unassigned preparer no longer reads other clients' request text.
 *
 * Role matrix (same as firm-analytics): firm_owner sees every client of the firm; firm_admin,
 * preparer and reviewer see only assigned clients (firm.clients.all is firm_owner only); a
 * platform admin with no firm role (null scope) sees every client-type company; a customer is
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
  const prep = await h.createTenant({ name: "T175 Prep" });
  await h.sql(`UPDATE users SET firm_role = 'preparer' WHERE id = $1`, [prep.user.id]);
  const asg = await owner.as.post(`/api/firm/clients/${a}/assign-staff`, {
    staffUserId: prep.user.id,
    action: "assign",
  });
  expect(asg.status, asg.text).toBe(200);
  return { owner, a, b, prep };
}

it("T-175: an assigned preparer sees only their client's request", async () => {
  const { prep } = await setup();
  expect(await queue(prep)).toEqual(["T175 secret for A"]);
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
  const admin = await h.createTenant({ name: "T175 FAdmin", firmRole: "firm_admin" });
  expect(await queue(admin)).toEqual([]);
  const asg = await owner.as.post(`/api/firm/clients/${a}/assign-staff`, {
    staffUserId: admin.user.id,
    action: "assign",
  });
  expect(asg.status, asg.text).toBe(200);
  expect(await queue(admin)).toEqual(["T175 secret for A"]);
  const platform = await h.createTenant({ name: "T175 Platform", isAdmin: true });
  expect(await queue(platform)).toEqual(expect.arrayContaining(both));
});

it("T-175: a non-firm customer is refused", async () => {
  await setup();
  const customer = await h.createTenant({ name: "T175 Customer" });
  const r = await customer.as.get("/api/firm/value-ops/handoff-requests");
  expect(r.status).toBe(403);
});
