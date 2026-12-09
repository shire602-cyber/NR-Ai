/**
 * T-449: upsertClientServicePlan stores the acting firm on engagements.firm_id. Creating a client
 * with a service scope sets it; updating a null-firm row fills it; an already-set (other) firm is
 * never overwritten.
 */
import { expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

async function engagementFirms(companyId: string): Promise<(string | null)[]> {
  const rows = await h.sql<{ firm_id: string | null }>(
    `SELECT firm_id FROM engagements WHERE company_id = $1 AND status = 'active'`,
    [companyId]
  );
  return rows.map((r) => r.firm_id);
}

it("T-449 service plan create stores firm id; update fills null and keeps a set firm", async () => {
  const owner = await h.createTenant({ name: "Firm449", firmRole: "firm_owner" });
  const { resolveFirmContext } = await import("../../server/services/firm/scope");
  const firmId = (await resolveFirmContext({ id: owner.user.id }))!.firmId;

  const created = await owner.as.post("/api/firm/clients", {
    name: "T449 Client",
    trnVatNumber: "100000000000003",
    serviceScope: ["vat", "bookkeeping"],
  });
  expect(created.status, created.text).toBe(201);
  const companyId = created.body.id as string;
  expect(await engagementFirms(companyId)).toEqual([firmId]);

  // A legacy row with no firm gets the acting firm on update.
  await h.sql(`UPDATE engagements SET firm_id = NULL WHERE company_id = $1`, [companyId]);
  const filled = await owner.as.put(`/api/firm/clients/${companyId}`, { serviceScope: ["vat"] });
  expect(filled.status, filled.text).toBe(200);
  expect(await engagementFirms(companyId)).toEqual([firmId]);

  // T-759: a row owned by another firm is never reassigned or edited; the acting firm gets its
  // own engagement.
  const [other] = await h.sql<{ id: string }>(
    `INSERT INTO firms (name, slug, status, is_nr) VALUES ($1, $2, 'active', false) RETURNING id`,
    ["T449 Other Firm", "t449-other-firm"]
  );
  await h.sql(`UPDATE engagements SET firm_id = $2 WHERE company_id = $1`, [companyId, other.id]);
  const kept = await owner.as.put(`/api/firm/clients/${companyId}`, {
    serviceScope: ["vat", "corporate_tax"],
  });
  expect(kept.status, kept.text).toBe(200);
  expect((await engagementFirms(companyId)).sort()).toEqual([firmId, other.id].sort());
  const [otherRow] = await h.sql<{ services_included: string }>(
    `SELECT services_included FROM engagements WHERE company_id = $1 AND firm_id = $2`,
    [companyId, other.id]
  );
  expect(JSON.parse(otherRow.services_included)).toEqual(["vat"]);
});
