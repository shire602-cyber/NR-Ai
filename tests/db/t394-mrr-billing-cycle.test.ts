/**
 * T-394: firm MRR is normalised by billing cycle. monthly 1,000 + quarterly 3,000 + annual 12,000
 * count as 1,000 + 1,000 + 1,000; a one-off 5,000 and a non-active engagement are excluded.
 * Another firm's engagement never leaks in.
 */
import { expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const TRN = "100000000000003";

async function seed(
  owner: Tenant,
  firmId: string,
  name: string,
  fee: number,
  cycle: string,
  status = "active"
) {
  const r = await owner.as.post("/api/firm/clients", { name, trnVatNumber: TRN });
  expect(r.status, r.text).toBe(201);
  await h.sql(
    `INSERT INTO engagements (company_id, firm_id, start_date, monthly_fee, billing_cycle, status)
     VALUES ($1, $2, now(), $3, $4, $5)`,
    [r.body.id, firmId, fee, cycle, status]
  );
}

it("T-394 totalMRR normalises fees by billing cycle", async () => {
  const owner = await h.createTenant({ name: "MrrFirm", firmRole: "firm_owner" });
  const { resolveFirmContext } = await import("../../server/services/firm/scope");
  const firmId = (await resolveFirmContext({ id: owner.user.id }))!.firmId;

  await seed(owner, firmId, "Mrr Monthly", 1000, "monthly");
  await seed(owner, firmId, "Mrr Quarterly", 3000, "quarterly");
  await seed(owner, firmId, "Mrr Annual", 12000, "annually");
  await seed(owner, firmId, "Mrr OneOff", 5000, "one_off");
  await seed(owner, firmId, "Mrr OnHold", 9000, "monthly", "on_hold");

  const res = await owner.as.get("/api/firm/analytics/revenue");
  expect(res.status, res.text).toBe(200);
  expect(res.body.totalMRR).toBe(3000);
});

async function clientId(owner: Tenant, name: string): Promise<string> {
  const r = await owner.as.post("/api/firm/clients", { name, trnVatNumber: TRN });
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
}

async function engage(companyId: string, firmId: string, fee: number, cycle: string) {
  await h.sql(
    `INSERT INTO engagements (company_id, firm_id, start_date, monthly_fee, billing_cycle, status)
     VALUES ($1, $2, now(), $3, $4, 'active')`,
    [companyId, firmId, fee, cycle]
  );
}

it("T-431 value-ops nraMonthlyFee, unpriced flag and projected revenue tie to totalMRR; a second firm never leaks in", async () => {
  const owner = await h.createTenant({ name: "MrrFirm431", firmRole: "firm_owner" });
  const { resolveFirmContext } = await import("../../server/services/firm/scope");
  const firmId = (await resolveFirmContext({ id: owner.user.id }))!.firmId;

  // The file shares one database, so measure what this test adds.
  const before = await owner.as.get("/api/firm/analytics/revenue");
  expect(before.status, before.text).toBe(200);

  // Two quarterly 100.00 clients: 33.33 each per client, but rounded once on the total.
  const qa = await clientId(owner, "T431 Quarterly A");
  const qb = await clientId(owner, "T431 Quarterly B");
  await engage(qa, firmId, 100, "quarterly");
  await engage(qb, firmId, 100, "quarterly");
  // One client with two active engagements: every engagement counts (1000 + 100/3).
  const multi = await clientId(owner, "T431 Multi");
  await engage(multi, firmId, 1000, "monthly");
  await engage(multi, firmId, 100, "quarterly");
  // A positive fee on a cycle we cannot recognise is not MRR, so the client stays unpriced.
  const unknown = await clientId(owner, "T431 Unknown Cycle");
  await engage(unknown, firmId, 500, "weird");
  const none = await clientId(owner, "T431 No Engagement");

  // Another firm's active engagement on its own company must not reach this firm's figures.
  const other = await h.createTenant({ name: "OtherFirmOwner431" });
  const [secondFirm] = await h.sql(
    `INSERT INTO firms (name, slug, status, is_nr) VALUES ($1, $2, 'active', false) RETURNING id`,
    ["T431 Second Firm LLC", "t431-second-firm"]
  );
  await engage(other.company.id, secondFirm.id as string, 7000, "monthly");

  const revenue = await owner.as.get("/api/firm/analytics/revenue");
  expect(revenue.status, revenue.text).toBe(200);
  const vo = await owner.as.get("/api/firm/value-ops");
  expect(vo.status, vo.text).toBe(200);

  const row = (id: string) =>
    vo.body.clients.find((c: { companyId: string }) => c.companyId === id);
  expect(row(qa).money.nraMonthlyFee).toBe(33.33);
  expect(row(qb).money.nraMonthlyFee).toBe(33.33);
  expect(row(multi).money.nraMonthlyFee).toBe(1033.33);
  expect(row(unknown).money.nraMonthlyFee).toBe(0);
  expect(row(none).money.nraMonthlyFee).toBe(0);
  expect(vo.body.clients.map((c: { companyId: string }) => c.companyId)).not.toContain(
    other.company.id
  );

  // Per-client figures add to 1099.99; the total is rounded once: 40000 + 40000 + 1240000
  // twelfths = 110000 fils, so +1100.00 (the second firm's 7000 is not in it).
  expect(revenue.body.totalMRR - before.body.totalMRR).toBeCloseTo(1100, 2);
  expect(vo.body.summary.projectedNraMonthlyRevenue).toBe(revenue.body.totalMRR);

  // Unpriced flag: the lane counts clients whose normalised fee is above zero.
  const priced = vo.body.clients.filter(
    (c: { money: { nraMonthlyFee: number } }) => c.money.nraMonthlyFee > 0
  ).length;
  const profit = vo.body.opportunities.find(
    (o: { lane: string }) => o.lane === "nra_profitability"
  );
  expect(profit.valueMetric).toBe(`${priced} priced clients`);
  const unpriced = vo.body.clients.filter(
    (c: { money: { nraMonthlyFee: number } }) => c.money.nraMonthlyFee === 0
  ).length;
  expect(unpriced).toBeGreaterThanOrEqual(2); // the unknown-cycle client and the no-engagement client
  expect(profit.count).toBeGreaterThanOrEqual(unpriced);
});

it("T-442 one MRR population: linked customer org counts in both, deleted counts in neither, other firm's engagement excluded", async () => {
  const owner = await h.createTenant({ name: "MrrFirm442", firmRole: "firm_owner" });
  const { resolveFirmContext } = await import("../../server/services/firm/scope");
  const firmId = (await resolveFirmContext({ id: owner.user.id }))!.firmId;

  const beforeRev = await owner.as.get("/api/firm/analytics/revenue");
  const beforeVo = await owner.as.get("/api/firm/value-ops");
  expect(beforeRev.status, beforeRev.text).toBe(200);
  expect(beforeVo.status, beforeVo.text).toBe(200);

  // A plain client: 1000 monthly.
  const plain = await clientId(owner, "T442 Plain");
  await engage(plain, firmId, 1000, "monthly");

  // A linked customer-type organisation (client-link accepted) with an active 600 monthly fee.
  const cust = await h.createTenant({ name: "T442CustomerOrg" });
  await h.sql(`UPDATE companies SET company_type = 'customer' WHERE id = $1`, [cust.company.id]);
  await h.sql(
    `INSERT INTO firm_client_links (firm_id, company_id, status, accepted_at) VALUES ($1, $2, 'active', now())`,
    [firmId, cust.company.id]
  );
  await engage(cust.company.id, firmId, 600, "monthly");

  // A deleted company with an active engagement counts nowhere.
  const gone = await clientId(owner, "T442 Deleted");
  await engage(gone, firmId, 4000, "monthly");
  await h.sql(`UPDATE companies SET deleted_at = now() WHERE id = $1`, [gone]);

  // A second firm also has an active engagement on the shared plain client: excluded.
  const [secondFirm] = await h.sql(
    `INSERT INTO firms (name, slug, status, is_nr) VALUES ($1, $2, 'active', false) RETURNING id`,
    ["T442 Second Firm LLC", "t442-second-firm"]
  );
  await engage(plain, secondFirm.id as string, 9000, "monthly");

  const rev = await owner.as.get("/api/firm/analytics/revenue");
  const vo = await owner.as.get("/api/firm/value-ops");
  expect(rev.status, rev.text).toBe(200);
  expect(vo.status, vo.text).toBe(200);

  expect(rev.body.totalMRR - beforeRev.body.totalMRR).toBeCloseTo(1600, 2);
  expect(
    vo.body.summary.projectedNraMonthlyRevenue - beforeVo.body.summary.projectedNraMonthlyRevenue
  ).toBeCloseTo(1600, 2);
  expect(vo.body.summary.projectedNraMonthlyRevenue).toBe(rev.body.totalMRR);
});
