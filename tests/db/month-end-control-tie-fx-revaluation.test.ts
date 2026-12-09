/**
 * Month-end control tie FX revaluation: the A/R and A/P control ties compare GL 1040 / 2010 with
 * the aging's adjustedAgingTotal (documents less credits plus the unrealised revaluation), so a
 * multi-currency company that has run revaluation still ties. An AED-only company is unchanged.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function tenant(name: string): Promise<Tenant> {
  return h.createTenant({
    name,
    planId: "professional",
    companyColumns: { trn_vat_number: "100000000000003", emirate: "dubai" },
  });
}

async function rate(t: Tenant, r: number, effectiveDate: string) {
  const x = await t.as.post(`/api/companies/${t.company.id}/exchange-rates`, {
    fromCurrency: "USD",
    rate: r,
    effectiveDate,
  });
  expect(x.status, x.text).toBeLessThan(300);
}

async function ties(t: Tenant, from: string, to: string) {
  const { controlAccountTies } = await import("../../server/services/control-account-ties.service");
  const all = await controlAccountTies(t.company.id, from, to);
  const byKey = (k: string) => all.find((x) => x.key === k)!;
  return { receivables: byKey("receivables"), payables: byKey("payables") };
}

describe("month-end control tie FX revaluation", () => {
  it("receivables and payables ties pass after revaluing USD documents", async () => {
    const t = await tenant("TieFx");
    const cid = t.company.id;
    await rate(t, 3.6725, "2026-10-01");
    const inv = await t.as.post(`/api/companies/${cid}/invoices`, {
      customerName: "Acme LLC",
      placeOfSupplyEmirate: "dubai",
      date: "2026-10-02",
      currency: "USD",
      exchangeRate: 3.6725,
      lines: [
        {
          description: "Export consulting",
          quantity: 1,
          unitPrice: 1000,
          vatRate: 0,
          vatSupplyType: "zero_rated",
        },
      ],
    });
    expect(inv.status, inv.text).toBe(200);
    const sent = await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" });
    expect(sent.status, sent.text).toBe(200);
    const bill = await t.as.post(`/api/companies/${cid}/bills`, {
      vendor_name: "US Supplier",
      bill_number: "B-FX-1",
      bill_date: "2026-10-03",
      due_date: "2026-12-31",
      currency: "USD",
      exchange_rate: 3.6725,
      line_items: [{ description: "Hosting", quantity: 1, unit_price: 500, vat_rate: 0 }],
    });
    expect(bill.status, bill.text).toBe(200);
    const ap = await t.as.post(`/api/bills/${bill.body.id}/approve`, {});
    expect(ap.status, ap.text).toBe(200);

    await rate(t, 3.69, "2026-10-31");
    const run = await t.as.post(`/api/companies/${cid}/exchange-rates/revalue`, {
      asOf: "2026-10-31",
    });
    expect(run.status, run.text).toBe(201);

    // Precondition: revaluation moved the GL away from the raw aging total.
    const arRep = await t.as.get(`/api/companies/${cid}/reports/aged-receivables?asOf=2026-10-31`);
    expect(arRep.body.fxRevaluation).not.toBe(0);
    const apRep = await t.as.get(`/api/companies/${cid}/reports/aged-payables?asOf=2026-10-31`);
    expect(apRep.body.fxRevaluation).not.toBe(0);

    const { receivables, payables } = await ties(t, "2026-10-01", "2026-10-31");
    expect(receivables.difference).toBe(0);
    expect(receivables.reconciled).toBe(true);
    expect(payables.difference).toBe(0);
    expect(payables.reconciled).toBe(true);
  });

  it("an AED-only company is unchanged", async () => {
    const t = await tenant("TieAed");
    const cid = t.company.id;
    const inv = await t.as.post(`/api/companies/${cid}/invoices`, {
      customerName: "Acme LLC",
      placeOfSupplyEmirate: "dubai",
      date: "2026-10-02",
      lines: [{ description: "Job", quantity: 1, unitPrice: 1000, vatRate: 5 }],
    });
    expect(inv.status, inv.text).toBe(200);
    const sent = await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" });
    expect(sent.status, sent.text).toBe(200);
    const { receivables, payables } = await ties(t, "2026-10-01", "2026-10-31");
    expect(receivables.difference).toBe(0);
    expect(receivables.reconciled).toBe(true);
    expect(payables.difference).toBe(0);
  });
});
