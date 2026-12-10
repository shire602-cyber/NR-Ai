/**
 * T-555: a VAT 201 for the period that contains the company's VAT registration date reports only
 * documents dated on or after that date (Dubai day). Pre-registration turnover is not taxable
 * supply on the return. Boxes 12-14 and the GL reconciliation move with the document range.
 */
import { describe, expect, it } from "vitest";
import { postJournalEntry, useHarness, type Tenant } from "./harness";

const h = useHarness();
const TRN = "100000000000003";
const SUPPLIER_TRN = "100222333400003";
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

  it("includes a document on the registration day and excludes the day before", async () => {
    const t = await vatTenant();
    await issued(t, "2026-11-14", { unitPrice: 100, vatRate: 5 });
    await issued(t, "2026-11-15", { unitPrice: 300, vatRate: 5 });
    const v = await compute(t);
    expect(v.boxes.box1bDubaiAmount).toBe(300);
    expect(v.boxes.box1bDubaiVat).toBe(15);
  });

  it("reads a registration date stored at UTC midnight (company settings) as the same Dubai day", async () => {
    const t = await vatTenant({ tax_registration_date: "2026-11-15T00:00:00Z" });
    await issued(t, "2026-11-14", { unitPrice: 100, vatRate: 5 });
    await issued(t, "2026-11-15", { unitPrice: 300, vatRate: 5 });
    const v = await compute(t);
    expect(v.boxes.box1bDubaiAmount).toBe(300);
  });

  it("warns about excluded pre-registration documents with count and VAT total", async () => {
    const t = await vatTenant();
    await seed(t);
    const v = await compute(t);
    const w = v.issues.find((i: { code: string }) => i.code === "VAT_PRE_REGISTRATION_EXCLUDED");
    expect(w).toBeTruthy();
    expect(w.severity).toBe("warning");
    expect(w.message).toContain("2 document(s)");
    expect(w.message).toContain("output VAT 50.00");
    expect(w.message).toContain("input VAT up to 0.00");
    expect(w.message).toContain("input_correction");
  });

  it("applies the same cut to bills (Boxes 9 and 10) and warns with the input VAT", async () => {
    const t = await vatTenant();
    for (const [date, price] of [
      ["2026-11-10", 400],
      ["2026-12-02", 200],
    ] as const) {
      const b = await t.as.post(`/api/companies/${t.company.id}/bills`, {
        vendor_name: "Local Supplies LLC",
        vendor_trn: SUPPLIER_TRN,
        bill_number: `B-${date}`,
        bill_date: date,
        due_date: "2026-12-30",
        line_items: [{ description: "Supplies", quantity: 1, unit_price: price, vat_rate: 5 }],
      });
      expect(b.status, b.text).toBe(200);
      const a = await t.as.post(`/api/bills/${b.body.id}/approve`, {});
      expect(a.status, a.text).toBe(200);
    }
    const v = await compute(t);
    expect(v.boxes.box9ExpensesAmount).toBe(200);
    expect(v.boxes.box9ExpensesVat).toBe(10);
    const w = v.issues.find((i: { code: string }) => i.code === "VAT_PRE_REGISTRATION_EXCLUDED");
    expect(w.message).toContain("input VAT up to 20.00");
  });

  it("registration on the last day of the range keeps only that day", async () => {
    const t = await vatTenant({ tax_registration_date: "2026-11-29T20:00:00Z" });
    await issued(t, "2026-11-29", { unitPrice: 100, vatRate: 5 });
    await issued(t, "2026-11-30", { unitPrice: 400, vatRate: 5 });
    const v = await compute(t, "from=2026-10-01&to=2026-11-30");
    expect(v.boxes.box1bDubaiAmount).toBe(400);
  });

  it("a range entirely before registration reports nothing and warns", async () => {
    const t = await vatTenant();
    await seed(t);
    const v = await compute(t, "from=2026-10-01&to=2026-10-31");
    expect(v.boxes.box1bDubaiAmount).toBe(0);
    expect(v.boxes.box4ZeroRatedAmount).toBe(0);
    expect(v.boxes.box14PayableTax).toBe(0);
    expect(v.issues.map((i: { code: string }) => i.code)).toContain(
      "VAT_PRE_REGISTRATION_EXCLUDED"
    );
  });

  it("a return adjustment saved on the first (registration) period still lands in its box and Box 14", async () => {
    const t = await vatTenant();
    await issued(t, "2026-12-01", { unitPrice: 200, vatRate: 5 });
    const adj = await t.as.post(`/api/companies/${t.company.id}/vat/adjustments`, {
      periodStart: "2026-10-01",
      periodEnd: "2026-12-31",
      kind: "input_correction",
      amount: 100,
      vatAmount: 5,
      reason: "Pre-registration stock purchase input tax",
    });
    expect(adj.status, adj.text).toBeLessThan(300);
    const v = await compute(t);
    expect(v.counts.returnAdjustments).toBe(1);
    expect(v.boxes.box9ExpensesAdj).toBe(5);
    expect(v.boxes.box13RecoverableTax).toBe(5);
    expect(v.boxes.box14PayableTax).toBe(5);
  });

  it("registration after the range: a saved return adjustment is not counted in the warning totals", async () => {
    // Registration (2027-01-15) is after the filing period, so the whole period is pre-registration.
    const t = await vatTenant({ tax_registration_date: "2027-01-14T20:00:00Z" });
    await issued(t, "2026-12-01", { unitPrice: 200, vatRate: 5 });
    const adj = await t.as.post(`/api/companies/${t.company.id}/vat/adjustments`, {
      periodStart: "2026-10-01",
      periodEnd: "2026-12-31",
      kind: "input_correction",
      amount: 100,
      vatAmount: 5,
      reason: "Pre-registration stock purchase input tax",
    });
    expect(adj.status, adj.text).toBeLessThan(300);
    const v = await compute(t);
    expect(v.boxes.box9ExpensesAdj).toBe(5);
    expect(v.boxes.box1bDubaiAmount).toBe(0);
    const w = v.issues.find((i: { code: string }) => i.code === "VAT_PRE_REGISTRATION_EXCLUDED");
    expect(w.message).toContain("output VAT 10.00");
    expect(w.message).toContain("input VAT up to 0.00");
  });

  it("warns when the only pre-registration VAT is a manual output-VAT journal", async () => {
    const t = await vatTenant();
    await postJournalEntry(t, {
      date: "2026-10-20",
      lines: [
        { code: "1020", debit: 1050 },
        { code: "4010", credit: 1000 },
        { code: "2020", credit: 50 },
      ],
    });
    const v = await compute(t);
    const w = v.issues.find((i: { code: string }) => i.code === "VAT_PRE_REGISTRATION_EXCLUDED");
    expect(w).toBeTruthy();
    expect(w.message).toContain("output VAT 50.00");
  });
});
