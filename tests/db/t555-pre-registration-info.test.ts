/**
 * T-555 x T-1069: the pre-registration warning reports the VAT on bills dated before the VAT
 * registration date (read for information only), while no box on any return, and no ledger
 * balance, ever claims that VAT.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const SUPPLIER_TRN = "100222333400003";
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function vatTenant() {
  return h.createTenant({
    companyColumns: {
      trn_vat_number: "100000000000003",
      emirate: "dubai",
      vat_filing_frequency: "Quarterly",
      vat_period_start_month: 1,
      // Dubai midnight of 2026-11-15.
      tax_registration_date: "2026-11-14T20:00:00Z",
    },
  });
}

async function bill(t: Tenant, date: string, extra: Record<string, unknown>, lines: unknown[]) {
  const b = await t.as.post(`${base(t)}/bills`, {
    vendor_name: "Local Supplies LLC",
    vendor_trn: SUPPLIER_TRN,
    bill_number: `B-${date}-${Math.round(Math.random() * 1e6)}`,
    bill_date: date,
    due_date: "2026-12-30",
    line_items: lines,
    ...extra,
  });
  expect(b.status, b.text).toBe(200);
  const a = await t.as.post(`/api/bills/${b.body.id}/approve`, {});
  expect(a.status, a.text).toBe(200);
}

async function compute(t: Tenant, query: string) {
  const r = await t.as.get(`${base(t)}/vat/compute?${query}&detail=true`);
  expect(r.status, r.text).toBe(200);
  return r.body;
}

const warning = (v: { issues: Array<{ code: string; message: string }> }) =>
  v.issues.find((i) => i.code === "VAT_PRE_REGISTRATION_EXCLUDED");

describe("T-555 pre-registration warning reads bills for information only", () => {
  it("reports a multi-line pre-registration bill, claims nothing on this or an earlier return", async () => {
    const t = await vatTenant();
    await bill(t, "2026-11-10", {}, [
      { description: "Supplies A", quantity: 1, unit_price: 300, vat_rate: 5 },
      { description: "Supplies B", quantity: 1, unit_price: 100, vat_rate: 5 },
    ]);
    const quarter = await compute(t, "from=2026-10-01&to=2026-12-31");
    expect(warning(quarter)?.message).toContain("input VAT up to 20.00");
    for (const k of ["box9ExpensesVat", "box10ReverseChargeVat", "box13RecoverableTax"]) {
      expect(quarter.boxes[k], k).toBe(0);
    }
    expect(quarter.boxes.box9ExpensesAmount).toBe(0);
    // An earlier period that ends before registration: the bill is in range, still claims nothing.
    const earlier = await compute(t, "from=2026-10-01&to=2026-11-14");
    expect(earlier.boxes.box9ExpensesVat).toBe(0);
    expect(earlier.boxes.box10ReverseChargeVat).toBe(0);
    expect(earlier.boxes.box13RecoverableTax).toBe(0);
    const stored = await h.sql<{ b: string | null }>(
      `SELECT recoverable_vat_base::text AS b FROM vendor_bills WHERE company_id = $1`,
      [t.company.id]
    );
    expect(Number(stored[0].b)).toBe(0);
  });

  it("does not report a pre-registration bill whose own recovery percentage is 0", async () => {
    const t = await vatTenant();
    await bill(t, "2026-11-10", { recoverable_vat_percent: 0 }, [
      { description: "Blocked", quantity: 1, unit_price: 400, vat_rate: 5 },
    ]);
    const v = await compute(t, "from=2026-10-01&to=2026-12-31");
    expect(warning(v)).toBeUndefined();
  });

  it("reports a foreign-currency pre-registration bill in AED", async () => {
    const t = await vatTenant();
    await bill(t, "2026-11-10", { currency: "USD", exchange_rate: 4 }, [
      { description: "Imported service", quantity: 1, unit_price: 100, vat_rate: 5 },
    ]);
    const v = await compute(t, "from=2026-10-01&to=2026-12-31");
    expect(warning(v)?.message).toContain("input VAT up to 20.00");
    expect(v.boxes.box9ExpensesVat).toBe(0);
    expect(v.boxes.box13RecoverableTax).toBe(0);
  });
});
