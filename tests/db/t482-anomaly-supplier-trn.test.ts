/**
 * T-482: the anomaly "missing TRN" check resolves the supplier TRN like the VAT return:
 * the bill's own TRN, else the vendor master's TRN (same company).
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function vendor(t: Tenant, trn: string | null) {
  const [v] = await h.sql<{ id: string }>(
    `INSERT INTO vendors (company_id, name, trn) VALUES ($1, 'Master Vendor', $2) RETURNING id`,
    [t.company.id, trn]
  );
  return v.id;
}

async function bill(t: Tenant, vendorId: string | null, trn: string | null, n: string) {
  const [b] = await h.sql<{ id: string }>(
    `INSERT INTO vendor_bills (company_id, vendor_id, vendor_name, vendor_trn, bill_number, bill_date,
                               due_date, subtotal, vat_amount, total_amount, status)
     VALUES ($1, $2, 'Acme Supplies', $3, $4, CURRENT_DATE - 2, CURRENT_DATE + 20, 100, 5, 105, 'approved')
     RETURNING id`,
    [t.company.id, vendorId, trn, n]
  );
  return b.id;
}

async function missing(t: Tenant) {
  const res = await t.as.post(`/api/companies/${t.company.id}/anomalies/scan`, {});
  expect(res.status).toBe(200);
  return (res.body.anomalies as any[]).filter((a) => a.rule === "trn_missing");
}

describe("T-482 anomaly missing-TRN uses the VAT-return supplier TRN rule", () => {
  it("blank bill TRN with a vendor master TRN is not flagged", async () => {
    const t = await h.createTenant();
    const id = await bill(t, await vendor(t, "100123456700003"), "  ", "B-1");
    expect((await missing(t)).some((a) => a.relatedId === id)).toBe(false);
  });

  it("blank bill TRN and no vendor TRN is flagged", async () => {
    const t = await h.createTenant();
    const id = await bill(t, await vendor(t, null), "", "B-2");
    expect((await missing(t)).some((a) => a.relatedId === id)).toBe(true);
  });

  it("a bill with its own TRN is not flagged", async () => {
    const t = await h.createTenant();
    const id = await bill(t, null, "100123456700003", "B-3");
    expect((await missing(t)).some((a) => a.relatedId === id)).toBe(false);
  });

  it("another company's vendor TRN does not count", async () => {
    const t = await h.createTenant();
    const other = await h.createTenant();
    const id = await bill(t, await vendor(other, "100123456700003"), null, "B-4");
    expect((await missing(t)).some((a) => a.relatedId === id)).toBe(true);
  });
});
