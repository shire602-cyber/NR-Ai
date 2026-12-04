/**
 * T-228: GET /api/firm/analytics/revenue averaged only the top-10 clients' revenue over every
 * client, so a firm with more than 10 paying clients saw an understated "Avg revenue / client".
 * The total must be the unlimited sum over all accessible clients; the list stays top 10.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const TRN = "100000000000003";

async function insertPaid(
  engagementId: string,
  companyId: string,
  firmId: string,
  number: string,
  total: number
) {
  await h.sql(
    `INSERT INTO service_invoices (engagement_id, company_id, firm_id, invoice_number, invoice_date, due_date, subtotal, total, status, paid_at)
     VALUES ($1, $2, $3, $4, now(), now(), $5, $5, 'paid', now())`,
    [engagementId, companyId, firmId, number, total]
  );
}

async function seedClient(owner: Tenant, firmId: string, name: string, paid: number[]) {
  const r = await owner.as.post("/api/firm/clients", { name, trnVatNumber: TRN });
  expect(r.status, r.text).toBe(201);
  const companyId = r.body.id as string;
  const [eng] = await h.sql<{ id: string }>(
    `INSERT INTO engagements (company_id, firm_id, start_date) VALUES ($1, $2, now()) RETURNING id`,
    [companyId, firmId]
  );
  for (const [i, total] of paid.entries()) {
    await insertPaid(eng.id, companyId, firmId, `${name.replace(/\s+/g, "-")}-${i + 1}`, total);
  }
  return companyId;
}

describe("T-228 firm analytics revenue", () => {
  it("averages paid revenue over every accessible client, not just the top 10", async () => {
    const owner = await h.createTenant({ name: "RevFirm", firmRole: "firm_owner" });
    const { resolveFirmContext } = await import("../../server/services/firm/scope");
    const firmId = (await resolveFirmContext({ id: owner.user.id }))!.firmId;
    for (let i = 1; i <= 12; i++) {
      await seedClient(owner, firmId, `Rev Client ${i}`, [60, 40]);
    }

    // A second firm (its own firms row) with a client outside the NR firm and large paid
    // revenue must not leak into this firm's figures.
    const stranger = await h.createTenant({ name: "OtherFirmClient" });
    const [otherFirm] = await h.sql<{ id: string }>(
      `INSERT INTO firms (name, slug, status) VALUES ($1, $2, 'active') RETURNING id`,
      ["Other Firm", `other-firm-${Date.now()}`]
    );
    const [otherEng] = await h.sql<{ id: string }>(
      `INSERT INTO engagements (company_id, firm_id, start_date) VALUES ($1, $2, now()) RETURNING id`,
      [stranger.company.id, otherFirm.id]
    );
    await insertPaid(otherEng.id, stranger.company.id, otherFirm.id, "OTHER-1", 100000);

    const res = await owner.as.get("/api/firm/analytics/revenue");
    expect(res.status, res.text).toBe(200);
    expect(res.body.avgRevenuePerClient).toBe(100);
    expect(res.body.revenueByClient).toHaveLength(10);
    expect(
      (res.body.revenueByClient as { companyId: string }[]).some(
        (r) => r.companyId === stranger.company.id
      )
    ).toBe(false);
  });
});
