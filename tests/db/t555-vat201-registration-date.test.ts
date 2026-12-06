/**
 * T-555: a VAT 201 for the period that contains the company's VAT registration date reports only
 * documents dated on or after that date (Dubai day). Pre-registration turnover is not taxable
 * supply on the return. Boxes 12-14 and the GL reconciliation move with the document range.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const TRN = "100000000000003";
const QUARTER = "from=2026-10-01&to=2026-12-31";

async function vatTenant(columns: Record<string, unknown> = {}) {
  return h.createTenant({
    companyColumns: {
      trn_vat_number: TRN,
      emirate: "dubai",
      vat_filing_frequency: "Quarterly",
      vat_period_start_month: 1,
      // Dubai midnight of 2026-11-15 (the Dubai day is read with + 4 hours).
      tax_registration_date: "2026-11-14T20:00:00Z",
      ...columns,
    },
  });
}

async function issued(t: Tenant, date: string, line: Record<string, unknown>) {
  const c = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
    customerName: "Acme LLC",
    date,
    lines: [{ description: "Service", quantity: 1, ...line }],
  });
  expect(c.status, c.text).toBe(200);
  const s = await t.as.patch(`/api/invoices/${c.body.id}/status`, { status: "sent" });
  expect(s.status, s.text).toBe(200);
}

async function seed(t: Tenant) {
  await issued(t, "2026-10-20", { unitPrice: 1000, vatRate: 5 });
  await issued(t, "2026-10-20", { unitPrice: 500, vatRate: 0, vatSupplyType: "zero_rated" });
  await issued(t, "2026-12-01", { unitPrice: 200, vatRate: 5 });
}

async function compute(t: Tenant, query = QUARTER) {
  const r = await t.as.get(`/api/companies/${t.company.id}/vat/compute?${query}&detail=true`);
  expect(r.status, r.text).toBe(200);
  return r.body;
}

describe("T-555 VAT 201 honours the VAT registration date", () => {
  it("excludes documents dated before the registration date from every box", async () => {
    const t = await vatTenant();
    await seed(t);
    const v = await compute(t);
    expect(v.boxes.box1bDubaiAmount).toBe(200);
    expect(v.boxes.box1bDubaiVat).toBe(10);
    expect(v.boxes.box4ZeroRatedAmount).toBe(0);
    expect(v.boxes.box8TotalVat).toBe(10);
    expect(v.boxes.box12TotalDueTax).toBe(10);
    expect(v.boxes.box14PayableTax).toBe(10);
    expect(v.counts.invoices).toBe(1);
    expect(v.period.from).toBe("2026-10-01");
    expect(v.reconciliation.hasUnexplainedDifference).toBe(false);
  });

  it("keeps the whole quarter when the registration date is on or before the period start", async () => {
    const t = await vatTenant({ tax_registration_date: "2026-09-30T20:00:00Z" });
    await seed(t);
    const v = await compute(t);
    expect(v.boxes.box1bDubaiAmount).toBe(1200);
    expect(v.boxes.box4ZeroRatedAmount).toBe(500);
  });

  it("keeps the whole quarter when no registration date is recorded", async () => {
    const t = await vatTenant({ tax_registration_date: null });
    await seed(t);
    const v = await compute(t);
    expect(v.boxes.box1bDubaiAmount).toBe(1200);
    expect(v.boxes.box4ZeroRatedAmount).toBe(500);
  });
});
