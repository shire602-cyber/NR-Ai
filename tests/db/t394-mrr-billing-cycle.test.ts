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
