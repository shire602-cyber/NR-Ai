/**
 * T-792: (a) the plan reader hides legacy NULL-firm (NR) engagements from external firms;
 * (b) concurrent service-scope PUTs leave exactly one active engagement.
 */
import { describe, expect, it, vi } from "vitest";
import { useHarness, type Tenant } from "./harness";

process.env.FIRM_EXTERNAL_PRACTICES = "true";

// Runs once, just before the real upsert, so the test can revoke the link after the route's
// early access check and before the transaction takes the company lock.
const hook = vi.hoisted(() => ({ before: null as null | (() => Promise<void>) }));

vi.mock("../../server/routes/firm/shared", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/routes/firm/shared")>();
  return {
    ...real,
    upsertClientServicePlan: async (...args: Parameters<typeof real.upsertClientServicePlan>) => {
      const before = hook.before;
      hook.before = null;
      if (before) await before();
      return real.upsertClientServicePlan(...args);
    },
  };
});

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
    }
    const rows: Array<Record<string, any>> = Array.isArray(list.body)
      ? list.body
      : list.body.clients;
    const row = rows.find((r) => r.id === companyId);
    expect(row, list.text).toBeDefined();
    // The legacy fee and plan must not reach the external firm (parsed fields, not a text scan).
    const plan = row!.servicePlan ?? {};
    expect(Number(plan.monthlyFee ?? 0)).not.toBe(7777);
    expect(Number(row!.monthlyFee ?? 0)).not.toBe(7777);
    expect(plan.id ?? null).not.toBe(legacy.id);
  });
});

describe("T-792 engagement write lock", () => {
  it("a PUT whose firm link is revoked after the early access check is a 404 and creates no engagement", async () => {
    const b = await practice("T792R");
    const client = await h.createTenant({ name: "T792 revoked client" });
    const companyId = client.company.id;
    await h.sql(`DELETE FROM engagements WHERE company_id = $1`, [companyId]);
    await link(b.owner, client);
    hook.before = async () => {
      await h.sql(
        `UPDATE firm_client_links SET status = 'revoked', revoked_at = now() WHERE company_id = $1`,
        [companyId]
      );
    };
    const res = await b.owner.as.put(`/api/firm/clients/${companyId}`, {
      serviceScope: ["vat"],
    });
    expect(res.status, res.text).toBe(404);
    const rows = await h.sql(`SELECT id FROM engagements WHERE company_id = $1`, [companyId]);
    expect(rows).toHaveLength(0);
  });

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
