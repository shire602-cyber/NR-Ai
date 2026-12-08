/**
 * T-695: a pulled partial-recovery import bill puts only its recoverable share in the workpaper's
 * Box 13, matching the VAT 201 engine (Box 10 / net payable), and a re-pull stays stable.
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

describe("T-695 workpaper import recoverable share", () => {
  it("workpaper Box 10, 13 and 14 match computeVat201 for a 50% recoverable import", async () => {
    const t = await h.createTenant({
      companyColumns: {
        trn_vat_number: "100000000000003",
        emirate: "dubai",
        vat_filing_frequency: "Quarterly",
        vat_period_start_month: 1,
      },
    });
    const b = await t.as.post(`/api/companies/${t.company.id}/bills`, {
      vendor_name: "Overseas Goods Co",
      vendor_trn: null,
      bill_number: "IMP-1",
      bill_date: "2026-08-10",
      due_date: "2026-12-31",
      is_import: true,
      customs_declaration_no: "CD-1",
      import_vat_amount: 100,
      recoverable_vat_percent: 50,
      line_items: [{ description: "Goods", quantity: 1, unit_price: 2000, vat_rate: 5 }],
    });
    expect(b.status, b.text).toBe(200);
    expect((await t.as.post(`/api/bills/${b.body.id}/approve`, {})).status).toBe(200);

    const wp = await t.as.post(`/api/companies/${t.company.id}/vat-workpapers`, {
      periodStart: "2026-07-01",
      periodEnd: "2026-09-30",
    });
    expect(wp.status, wp.text).toBe(201);
    const base = `/api/companies/${t.company.id}/vat-workpapers/${wp.body.id}`;
    expect((await t.as.post(`${base}/pull-from-books`, {})).status).toBe(200);
    expect((await t.as.post(`${base}/rows/bulk-status`, { to: "approved" })).status).toBe(200);
    // A repeat pull skips documents already pulled and must not change the totals.
    expect((await t.as.post(`${base}/pull-from-books`, {})).status).toBe(200);
    expect((await t.as.post(`${base}/rows/bulk-status`, { to: "approved" })).status).toBe(200);

    const { computeVat201 } = await import("../../server/tax/vat-engine");
    const engine = await computeVat201({
      companyId: t.company.id,
      from: "2026-07-01",
      to: "2026-09-30",
      includeGroup: false,
    });
    const detail = await t.as.get(base);
    expect(detail.status, detail.text).toBe(200);
    const totals = detail.body.totals;
    expect(engine.boxesFils.box10ReverseChargeVat).toBe(5000);
    expect(totals.box6ImportsVat).toBe(100);
    expect(totals.box10ReverseChargeVat).toBe(engine.boxesFils.box10ReverseChargeVat / 100);
    expect(totals.box13RecoverableTax).toBe(engine.boxesFils.box13RecoverableTax / 100);
    expect(totals.box14PayableTax).toBe(engine.boxesFils.box14PayableTax / 100);
    expect(totals.box14PayableTax).toBe(50);
    expect(detail.body.box14Difference).toBe(0);
  });
});
