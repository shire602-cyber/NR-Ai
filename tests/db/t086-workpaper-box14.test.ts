/**
 * T-086: the workpaper's Box 14 is its own reconciliation sum (integer fils), and the workpaper
 * detail also serves the VAT 201 engine's Box 14 for the same period plus the difference.
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();
const TRN = "100000000000003";

async function setup() {
  const t = await h.createTenant({
    companyColumns: {
      trn_vat_number: TRN,
      emirate: "dubai",
      vat_filing_frequency: "Quarterly",
      vat_period_start_month: 1,
    },
  });
  const wp = await t.as.post(`/api/companies/${t.company.id}/vat-workpapers`, {
    periodStart: "2026-07-01",
    periodEnd: "2026-09-30",
  });
  expect(wp.status, wp.text).toBe(201);
  const base = `/api/companies/${t.company.id}/vat-workpapers/${wp.body.id}`;
  return { t, base };
}

const row = (over: Record<string, unknown> = {}) => ({
  rowCategory: "standard_sale",
  invoiceNumber: "INV-1",
  documentDate: "2026-08-15",
  emirate: "dubai",
  taxableAmount: 1000,
  vatAmount: 50,
  ...over,
});

describe("T-086 workpaper Box 14", () => {
  it("totals are unchanged for a normal case (hand-computed) and carry the engine comparison", async () => {
    const { t, base } = await setup();
    for (const r of [
      row(),
      row({ invoiceNumber: "INV-2", taxableAmount: 333.33, vatAmount: 16.67 }),
      row({
        rowCategory: "standard_expense",
        invoiceNumber: "BILL-1",
        emirate: null,
        taxableAmount: 200,
        vatAmount: 10,
      }),
    ]) {
      const created = await t.as.post(`${base}/rows`, r);
      expect(created.status, created.text).toBe(201);
    }
    expect((await t.as.post(`${base}/rows/bulk-status`, { to: "approved" })).status).toBe(200);

    const detail = await t.as.get(base);
    expect(detail.status, detail.text).toBe(200);
    // Output 1000 + 333.33 = 1333.33 (VAT 50 + 16.67 = 66.67); input VAT 10; 66.67 - 10 = 56.67.
    expect(detail.body.totals.box8TotalAmount).toBe(1333.33);
    expect(detail.body.totals.box8TotalVat).toBe(66.67);
    expect(detail.body.totals.box12TotalDueTax).toBe(66.67);
    expect(detail.body.totals.box11TotalVat).toBe(10);
    expect(detail.body.totals.box13RecoverableTax).toBe(10);
    expect(detail.body.totals.box14PayableTax).toBe(56.67);

    // The books hold no documents, so the engine's Box 14 is 0 and the difference is the sum.
    expect(detail.body.engineBox14PayableTax).toBe(0);
    expect(detail.body.box14Difference).toBe(56.67);
  });

  it("engineBox14PayableTax matches computeVat201; the difference moves when an approved row is removed", async () => {
    const { t, base } = await setup();
    const inv = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
      customerName: "Acme LLC",
      date: "2026-08-10",
      placeOfSupplyEmirate: "dubai",
      lines: [{ description: "Std", quantity: 1, unitPrice: 1000, vatRate: 5 }],
    });
    expect(inv.status, inv.text).toBe(200);
    expect(
      (await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" })).status
    ).toBe(200);
    expect((await t.as.post(`${base}/pull-from-books`, {})).status).toBe(200);
    expect((await t.as.post(`${base}/rows/bulk-status`, { to: "approved" })).status).toBe(200);

    const { computeVat201 } = await import("../../server/tax/vat-engine");
    const engine = await computeVat201({
      companyId: t.company.id,
      from: "2026-07-01",
      to: "2026-09-30",
      includeGroup: false,
    });
    expect(engine.boxesFils.box14PayableTax).toBe(5000);

    const matched = await t.as.get(base);
    expect(matched.body.totals.box14PayableTax).toBe(50);
    expect(matched.body.engineBox14PayableTax).toBe(engine.boxesFils.box14PayableTax / 100);
    expect(matched.body.box14Difference).toBe(0);

    const approved = (matched.body.rows as Array<{ id: string; status: string }>).find(
      (r) => r.status === "approved"
    )!;
    const removed = await t.as.delete(`${base}/rows/${approved.id}`);
    expect(removed.status, removed.text).toBe(200);

    const after = await t.as.get(base);
    expect(after.body.totals.box14PayableTax).toBe(0);
    expect(after.body.engineBox14PayableTax).toBe(50);
    expect(after.body.box14Difference).toBe(-50);
  });

  it("another company's workpaper is a 404 under your own company id", async () => {
    const { base } = await setup();
    const other = await h.createSecondTenant();
    const wpId = base.split("/").pop();
    const res = await other.as.get(`/api/companies/${other.company.id}/vat-workpapers/${wpId}`);
    expect(res.status).toBe(404);
  });
});
