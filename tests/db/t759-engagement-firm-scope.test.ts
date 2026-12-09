/**
 * T-759: the firm client PUT route's service-scope write is scoped to the caller's own firm.
 * Two firms linked to the same company each have their own engagement; firm B can no longer
 * overwrite servicesIncluded / engagementType on firm A's engagement.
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

type EngagementRow = { id: string; firm_id: string; services_included: string };
const engagementsOf = (companyId: string) =>
  h.sql<EngagementRow>(
    `SELECT id, firm_id, services_included FROM engagements WHERE company_id = $1 ORDER BY created_at`,
    [companyId]
  );

describe("T-759 engagement service scope is per firm", () => {
  it("firm B's PUT does not change firm A's engagement; firm A's own update still works", async () => {
    const a = await practice("T759A");
    const b = await practice("T759B");
    const client = await h.createTenant({ name: "T759 shared client" });
    const companyId = client.company.id;
    // One firm manages a company at a time: A's link ends before B's starts, but A's engagement
    // row stays active, which is what B's service-scope write used to take over.
    await link(a.owner, client);
    await h.sql(
      `UPDATE firm_client_links SET status = 'revoked', revoked_at = now() WHERE company_id = $1`,
      [companyId]
    );
    await link(b.owner, client);

    const [seeded] = await h.sql<{ id: string }>(
      `INSERT INTO engagements (company_id, firm_id, engagement_type, status, start_date, services_included)
       VALUES ($1, $2, 'full_service', 'active', now(), $3) RETURNING id`,
      [companyId, a.firmId, JSON.stringify(["vat", "bookkeeping", "accounting"])]
    );

    const byB = await b.owner.as.put(`/api/firm/clients/${companyId}`, { serviceScope: ["vat"] });
    expect(byB.status, byB.text).toBe(200);
    const afterB = await engagementsOf(companyId);
    const aRow = afterB.find((r) => r.id === seeded.id)!;
    expect(aRow.firm_id).toBe(a.firmId);
    expect(JSON.parse(aRow.services_included)).toEqual(["vat", "bookkeeping", "accounting"]);
    const bRows = afterB.filter((r) => r.firm_id === b.firmId);
    expect(bRows).toHaveLength(1);
    expect(JSON.parse(bRows[0].services_included)).toEqual(["vat"]);

    // Firm A's own update path (its link restored) still edits its own engagement.
    await h.sql(
      `UPDATE firm_client_links SET status = 'revoked', revoked_at = now() WHERE company_id = $1`,
      [companyId]
    );
    await link(a.owner, client);
    const byA = await a.owner.as.put(`/api/firm/clients/${companyId}`, {
      serviceScope: ["vat", "corporate_tax"],
    });
    expect(byA.status, byA.text).toBe(200);
    const afterA = await engagementsOf(companyId);
    expect(afterA).toHaveLength(2);
    expect(JSON.parse(afterA.find((r) => r.id === seeded.id)!.services_included).sort()).toEqual([
      "corporate_tax",
      "vat",
    ]);
    expect(JSON.parse(afterA.find((r) => r.firm_id === b.firmId)!.services_included)).toEqual([
      "vat",
    ]);
  });
});
