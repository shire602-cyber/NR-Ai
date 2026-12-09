/**
 * T-2008: month-end step 11 (control accounts) also compares the revaluation stored in the GL
 * (the aging report's fxRevaluation) with what the FX exposure engine computes for the period
 * end. A payment back-dated on or before the revaluation date after the revaluation ran makes
 * the stored revaluation stale; the control tie can still pass, so the step is flagged.
 * Reporting only: no journal is posted or changed.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, sql, useHarness, type Tenant } from "./harness";

const h = useHarness();
const STALE = "FX revaluation is out of date: undo it and run it again";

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

async function revaluedUsdInvoice(t: Tenant) {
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
  await rate(t, 3.69, "2026-10-31");
  const run = await t.as.post(`/api/companies/${cid}/exchange-rates/revalue`, {
    asOf: "2026-10-31",
  });
  expect(run.status, run.text).toBe(201);
  return inv.body.id as string;
}

async function step11(t: Tenant) {
  const res = await t.as.get(`/api/companies/${t.company.id}/month-end/checklist?period=2026-10`);
  expect(res.status, res.text).toBe(200);
  const item = (res.body.checklist as Array<Record<string, any>>).find(
    (c) => c.key === "control_accounts"
  )!;
  return item;
}

async function journalCount(t: Tenant): Promise<number> {
  const rows = await sql<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM journal_entries WHERE company_id = $1`,
    [t.company.id]
  );
  return Number(rows[0].n);
}

describe("T-2008 month-end step 11 stale FX revaluation", () => {
  it("flags the step when a payment is back-dated before the revaluation date", async () => {
    const t = await tenant("StaleReval");
    const invoiceId = await revaluedUsdInvoice(t);
    const before = await step11(t);
    expect(before.status, before.details).toBe("complete");

    const bank = await accountByCode(t, "1020");
    const pay = await t.as.post(`/api/companies/${t.company.id}/invoices/${invoiceId}/payments`, {
      amount: 1000,
      date: "2026-10-15",
      paymentAccountId: bank.id,
    });
    expect(pay.status, pay.text).toBe(201);

    const entriesBefore = await journalCount(t);
    const after = await step11(t);
    expect(after.status).toBe("incomplete");
    expect(after.details).toContain(STALE);
    expect(after.copy.details).toEqual({ key: "monthEnd.controls.fxStale", params: {} });
    expect(after.ties.find((x: any) => x.key === "receivables").fxRevaluationStale).toBe(true);
    // Reporting only: reading the checklist posts nothing.
    expect(await journalCount(t)).toBe(entriesBefore);
  });

  it("flags the payables tie when a bill payment is back-dated before the revaluation date", async () => {
    const t = await tenant("StaleRevalAp");
    const cid = t.company.id;
    await rate(t, 3.6725, "2026-10-01");
    const bill = await t.as.post(`/api/companies/${cid}/bills`, {
      vendor_name: "US Supplier",
      bill_number: "B-STALE-1",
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

    // Fresh: the stored A/P revaluation equals minus the engine's payable figure.
    const { computeFxExposure } = await import("../../server/services/fx/exposure");
    const exposure = await computeFxExposure(cid, "2026-10-31");
    expect(exposure.totals.payableFils).not.toBe(0);
    const apRep = await t.as.get(`/api/companies/${cid}/reports/aged-payables?asOf=2026-10-31`);
    expect(Math.round(apRep.body.fxRevaluation * 100)).toBe(-exposure.totals.payableFils);
    const before = await step11(t);
    expect(before.status, before.details).toBe("complete");

    const bank = await accountByCode(t, "1020");
    const pay = await t.as.post(`/api/bills/${bill.body.id}/payments`, {
      payment_date: "2026-10-15",
      amount: 500,
      payment_account_id: bank.id,
      exchange_rate: "3.6725",
    });
    expect(pay.status, pay.text).toBe(200);

    const after = await step11(t);
    expect(after.status).toBe("incomplete");
    expect(after.details).toContain(STALE);
    expect(after.ties.find((x: any) => x.key === "payables").fxRevaluationStale).toBe(true);
    expect(after.ties.find((x: any) => x.key === "receivables").fxRevaluationStale).toBe(false);
  });

  it("passes with no back-dating", async () => {
    const t = await tenant("FreshReval");
    await revaluedUsdInvoice(t);
    const item = await step11(t);
    expect(item.status, item.details).toBe("complete");
    expect(item.details).not.toContain(STALE);
    for (const x of item.ties) expect(x.fxRevaluationStale ?? false).toBe(false);
  });

  it("passes with no foreign balances", async () => {
    const t = await tenant("NoForeign");
    const inv = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
      customerName: "Acme LLC",
      placeOfSupplyEmirate: "dubai",
      date: "2026-10-02",
      lines: [{ description: "Job", quantity: 1, unitPrice: 1000, vatRate: 5 }],
    });
    expect(inv.status, inv.text).toBe(200);
    const sent = await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" });
    expect(sent.status, sent.text).toBe(200);
    const item = await step11(t);
    expect(item.status, item.details).toBe("complete");
    expect(item.details).not.toContain(STALE);
  });
});
