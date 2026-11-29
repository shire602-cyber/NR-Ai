/**
 * T-083: the Evidence Center takes Net VAT payable (VAT 201 Box 14) from the engine
 * (computeVat201 over the evidence VAT period, in fils) and never derives it from output minus
 * input. It is null only when the engine cannot compute the period (a DomainError), and null
 * values must flow through the workbook and PDF builders. The cash forecast treats a draft
 * return's Box 14 as a payment only when it is positive.
 *
 * Time is frozen at 2026-11-15. The evidence VAT period is the company's own tax period
 * (frequency and start month): Oct-Dec for Quarterly/start month 1, Nov-Jan for start month 2,
 * November for Monthly. Every pack VAT figure is the engine's, null when it cannot compute.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { freezeTime, useHarness, type Tenant } from "./harness";

const h = useHarness();
let restore: () => void;
beforeAll(() => {
  restore = freezeTime("2026-11-15T08:00:00Z");
});
afterAll(() => restore());

const base = (t: Tenant) => `/api/companies/${t.company.id}`;

function vatTenant(columns: Record<string, unknown> = {}) {
  return h.createTenant({
    companyColumns: {
      trn_vat_number: "100000000000003",
      emirate: "dubai",
      vat_filing_frequency: "Quarterly",
      vat_period_start_month: 1,
      ...columns,
    },
  });
}

async function sale(t: Tenant, unitPrice: number, date = "2026-11-10") {
  const inv = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Acme LLC",
    customerTrn: "100000000000011",
    date,
    placeOfSupplyEmirate: "dubai",
    lines: [{ description: "Job", quantity: 1, unitPrice, vatRate: 5 }],
  });
  expect(inv.status, inv.text).toBe(200);
  const sent = await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" });
  expect(sent.status, sent.text).toBe(200);
}

async function purchase(t: Tenant, unitPrice: number) {
  const bill = await t.as.post(`${base(t)}/bills`, {
    vendor_name: "Supplier LLC",
    vendor_trn: "100000000000029",
    bill_number: `B-T083-${unitPrice}`,
    bill_date: "2026-11-10",
    due_date: "2026-12-31",
    line_items: [{ description: "Supplies", quantity: 1, unit_price: unitPrice, vat_rate: 5 }],
  });
  expect(bill.status, bill.text).toBe(200);
  const ap = await t.as.post(`/api/bills/${bill.body.id}/approve`, {});
  expect(ap.status, ap.text).toBe(200);
}

async function center(t: Tenant) {
  const { buildEvidenceCenter } = await import("../../server/services/evidence-center.service");
  return buildEvidenceCenter(t.company.id);
}

describe("T-083 evidence center Net VAT payable", () => {
  it("is null (and the builders still run) when the engine cannot compute the period", async () => {
    // An issued sale with no place-of-supply emirate is a blocking issue: the engine throws 422.
    const t = await vatTenant();
    await sale(t, 1000);
    await h.sql(`UPDATE invoices SET place_of_supply_emirate = NULL WHERE company_id = $1`, [
      t.company.id,
    ]);
    const c = await center(t);
    expect(c.totals.vatNetPayable).toBeNull();
    expect(c.totals.refundExposure).toBeNull();
    expect(c.totals.vatOutputVat).toBeNull();
    expect(c.totals.vatInputVat).toBeNull();
    const refundWorkflow = c.workflows.find((w) => w.id === "refund_pack");
    expect(refundWorkflow?.metric).toBe("Not computed: no VAT figure for this period");
    const svc = await import("../../server/services/evidence-center.service");
    expect((await svc.buildEvidenceRefundPackWorkbook(c)).length).toBeGreaterThan(0);
    expect((await svc.buildEvidenceRefundPackCoverPdf(c)).length).toBeGreaterThan(0);
  });

  it("uses a positive engine Box 14 and reports no refund exposure", async () => {
    const t = await vatTenant();
    await sale(t, 1000);
    const c = await center(t);
    expect(c.period.vatStart).toBe("2026-10-01");
    expect(c.period.vatEnd).toBe("2026-12-31");
    expect(c.totals.vatOutputVat).toBe(50);
    expect(c.totals.vatInputVat).toBe(0);
    expect(c.totals.vatNetPayable).toBe(50);
    expect(c.totals.vatOutputVat! - c.totals.vatInputVat!).toBe(c.totals.vatNetPayable);
    expect(c.totals.refundExposure).toBe(0);
  });

  it("uses the company's own VAT period: start month 2 (Nov-Jan stagger)", async () => {
    const t = await vatTenant({ vat_period_start_month: 2 });
    await sale(t, 1000, "2026-11-10"); // inside Nov-Jan
    await sale(t, 2000, "2026-10-20"); // Aug-Oct period: excluded
    const c = await center(t);
    expect(c.period.vatStart).toBe("2026-11-01");
    expect(c.period.vatEnd).toBe("2027-01-31");
    expect(c.totals.vatNetPayable).toBe(50);
  });

  it("uses the company's own VAT period: Monthly", async () => {
    const t = await vatTenant({ vat_filing_frequency: "Monthly" });
    await sale(t, 1000, "2026-11-10");
    await sale(t, 2000, "2026-10-20"); // previous month: excluded
    const c = await center(t);
    expect(c.period.vatStart).toBe("2026-11-01");
    expect(c.period.vatEnd).toBe("2026-11-30");
    expect(c.totals.vatNetPayable).toBe(50);
  });

  it("uses a negative engine Box 14 as the refund exposure and raises the owner action", async () => {
    const t = await vatTenant();
    await purchase(t, 1000);
    const c = await center(t);
    expect(c.totals.vatNetPayable).toBe(-50);
    expect(c.totals.refundExposure).toBe(50);
    expect(c.ownerActions.some((a) => a.id === "refund-pack")).toBe(true);
  });
});

describe("T-083 cash forecast draft return Box 14", () => {
  async function forecastVat(t: Tenant, box14: number, ledgerVat: boolean) {
    if (ledgerVat) await sale(t, 1000);
    await h.sql(
      `INSERT INTO vat_returns (id, company_id, period_start, period_end, due_date, status, box14_payable_tax, created_by)
       VALUES (gen_random_uuid(), $1, '2026-10-01', '2026-12-31', '2026-11-28', 'draft', $2, $3)`,
      [t.company.id, box14, t.user.id]
    );
    const { generateCashFlowForecast } =
      await import("../../server/services/cashflow-forecast.service");
    const f = await generateCashFlowForecast(t.company.id, { days: 60 });
    return f.items.filter((i: { kind: string }) => i.kind === "vat");
  }

  it("positive Box 14: a payment attributed to the return", async () => {
    const t = await vatTenant();
    const items = await forecastVat(t, 120, false);
    expect(items).toHaveLength(1);
    expect(items[0].amount).toBe(-120);
    expect(items[0].sourceId).toBeTruthy();
  });

  it("negative Box 14 (with a positive ledger balance): no payment item", async () => {
    const t = await vatTenant();
    expect(await forecastVat(t, -75, true)).toHaveLength(0);
  });

  it("zero Box 14: no payment item", async () => {
    const t = await vatTenant();
    expect(await forecastVat(t, 0, false)).toHaveLength(0);
  });
});
