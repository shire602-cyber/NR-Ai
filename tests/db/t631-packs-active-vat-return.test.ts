/**
 * T-631: the CFO pack and the VAT filing pack use the active VAT return (activeVatReturnFilter),
 * the filing pack matches the exact period (not containment), and ties resolve deterministically.
 *
 * Client A, Q1 2026: a superseded original (status "amended", payable 100) and its filed amendment
 * (payable 250) share the period. The original's period_end carries a later time of day on the same
 * date, so an unfiltered "latest period end" pick would choose the superseded row.
 * Client B: a filed Q1 return and a Feb-Mar return that lies inside Q1 and ends later in the day;
 * the Q1 filing pack must pick the exact-period return.
 */
import { expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const TRN = "100000000000003";

async function newClient(firm: Tenant, name: string): Promise<string> {
  const created = await firm.as.post("/api/firm/clients", { name, trnVatNumber: TRN });
  expect(created.status, created.text).toBe(201);
  return created.body.id as string;
}

const filingPack = (firm: Tenant, companyId: string) =>
  firm.as.get(
    `/api/firm/clients/${companyId}/filing-pack?filingType=vat201&periodStart=2026-01-01&periodEnd=2026-03-31`
  );

let shared: ReturnType<typeof build> | null = null;
const setup = () => (shared ??= build());
async function build() {
  const firm = await h.createTenant({ name: "T631 Firm", firmRole: "firm_owner" });
  const a = await newClient(firm, "T631 Client A");
  const b = await newClient(firm, "T631 Client B");

  const [original] = await h.sql<{ id: string }>(
    `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status, fta_reference_number, created_by, box14_payable_tax)
     VALUES ($1, '2026-01-01', '2026-03-31 10:00:00', '2026-04-28', 'amended', 'FTA-ORIG', $2, 100) RETURNING id`,
    [a, firm.user.id]
  );
  const [amendment] = await h.sql<{ id: string }>(
    `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status, fta_reference_number, amends_return_id, created_by, box14_payable_tax)
     VALUES ($1, '2026-01-01', '2026-03-31', '2026-04-28', 'filed', 'FTA-AMEND', $2, $3, 250) RETURNING id`,
    [a, original.id, firm.user.id]
  );

  const [exact] = await h.sql<{ id: string }>(
    `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status, fta_reference_number, created_by, box14_payable_tax)
     VALUES ($1, '2026-01-01', '2026-03-31', '2026-04-28', 'filed', 'FTA-Q1', $2, 70) RETURNING id`,
    [b, firm.user.id]
  );
  await h.sql(
    `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status, created_by, box14_payable_tax)
     VALUES ($1, '2026-02-01', '2026-03-31 12:00:00', '2026-04-28', 'draft', $2, 5)`,
    [b, firm.user.id]
  );
  return { firm, a, b, originalId: original.id, amendmentId: amendment.id, exactId: exact.id };
}

it("[T-631] the VAT filing pack links the active amendment, not the superseded original", async () => {
  const { firm, a, originalId, amendmentId } = await setup();
  const pack = await filingPack(firm, a);
  expect(pack.status, pack.text).toBe(200);
  const exp = pack.body.exports.find((e: { key: string }) => e.key === "vat201_export");
  expect(exp.href).toBe(`/api/vat-returns/${amendmentId}/export`);
  expect(exp.href).not.toContain(originalId);
  const ready = pack.body.checklist.find((c: { key: string }) => c.key === "return_ready");
  expect(ready.done).toBe(true);
});

it("[T-631] the CFO pack reports the active amendment's VAT payable", async () => {
  const { firm, a } = await setup();
  const res = await firm.as.get(`/api/firm/value-ops/clients/${a}/cfo-pack`);
  expect(res.status, res.text).toBe(200);
  expect(res.body.metrics.vatPayable).toBe(250);
  expect(res.body.narrative.join(" ")).toContain("Latest VAT return is filed with AED 250");
});

it("[T-631] the VAT filing pack picks the exact-period return, not one contained in the range", async () => {
  const { firm, b, exactId } = await setup();
  const pack = await filingPack(firm, b);
  expect(pack.status, pack.text).toBe(200);
  const exp = pack.body.exports.find((e: { key: string }) => e.key === "vat201_export");
  expect(exp.href).toBe(`/api/vat-returns/${exactId}/export`);
});
