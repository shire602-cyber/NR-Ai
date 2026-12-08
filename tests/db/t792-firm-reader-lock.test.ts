/**
 * T-792: (a) the plan reader hides legacy NULL-firm (NR) engagements from external firms;
 * (b) concurrent service-scope PUTs leave exactly one active engagement.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

process.env.FIRM_EXTERNAL_PRACTICES = "true";

const h = useHarness();

async function practice(label: string) {
  const owner = await h.createTenant({ name: `${label} owner`, emailVerified: true });
  const [firm] = await h.sql<{ id: string }>(
    `INSERT INTO firms (name, slug, status, is_nr) VALUES ($1, $2, 'active', false) RETURNING id`,
    [`${label} practice`, `${label.toLowerCase()}-${owner.user.id.slice(0, 8)}`]
  );
  await h.sql(`INSERT INTO firm_members (firm_id, user_id, role) VALUES ($1, $2, 'firm_owner')`, [
    firm.id,
    owner.user.id,
  ]);
  return { owner, firmId: firm.id };
}

async function link(owner: Tenant, client: Tenant) {
  const sent = await owner.as.post("/api/firm/client-links", {
    inviteeEmail: client.email,
    accessLevel: "full",
  });
  expect(sent.status, sent.text).toBe(201);
  const accepted = await client.as.post(`/api/firm-invitations/${sent.body.link.id}/accept`, {
    companyId: client.company.id,
  });
  expect(accepted.status, accepted.text).toBe(200);
}

describe("T-792 plan reader", () => {
  it("external firm B does not see the NR NULL-firm engagement or its fee", async () => {
    const b = await practice("T792B");
    const client = await h.createTenant({ name: "T792 legacy client" });
    const companyId = client.company.id;
    await h.sql(`DELETE FROM engagements WHERE company_id = $1`, [companyId]);
    const [legacy] = await h.sql<{ id: string }>(
      `INSERT INTO engagements (company_id, firm_id, engagement_type, status, start_date, services_included, monthly_fee)
       VALUES ($1, NULL, 'full_service', 'active', now(), $2, 7777) RETURNING id`,
      [companyId, JSON.stringify(["vat", "bookkeeping", "accounting"])]
    );
    await link(b.owner, client);

    const list = await b.owner.as.get("/api/firm/clients");
    expect(list.status, list.text).toBe(200);
    expect(list.text).toContain(companyId);
    const detail = await b.owner.as.get(`/api/firm/clients/${companyId}/summary`);
    expect(detail.status, detail.text).toBe(200);
    const dash = await b.owner.as.get("/api/firm/bookkeeper-dashboard");
    expect(dash.status, dash.text).toBe(200);
    for (const res of [list, detail, dash]) {
      expect(res.text).not.toContain(legacy.id);
      expect(res.text).not.toMatch(/7777/);
    }
  });
});

describe("T-792 engagement write lock", () => {
  it("two concurrent PUTs leave exactly one active engagement for the firm", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const b = await practice("T792C");
    const client = await h.createTenant({ name: "T792 race client" });
    const companyId = client.company.id;
    await h.sql(`DELETE FROM engagements WHERE company_id = $1`, [companyId]);
    await link(b.owner, client);
    const [r1, r2] = await Promise.all([
      b.owner.as.put(`/api/firm/clients/${companyId}`, { serviceScope: ["vat"] }),
      b.owner.as.put(`/api/firm/clients/${companyId}`, { serviceScope: ["bookkeeping"] }),
    ]);
    expect(r1.status, r1.text).toBe(200);
    expect(r2.status, r2.text).toBe(200);
    const rows = await h.sql(
      `SELECT id FROM engagements WHERE company_id = $1 AND firm_id = $2 AND status = 'active'`,
      [companyId, b.firmId]
    );
    expect(rows).toHaveLength(1);
  });
});
