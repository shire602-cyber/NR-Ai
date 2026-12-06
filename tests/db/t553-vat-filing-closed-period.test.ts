/**
 * T-553: a closed (locked) period must not block recording the VAT filing or generating the
 * return. Month-end close step 7 needs a prepared return, so the normal order is prepare,
 * close, then record the FTA reference. Filing posts nothing by itself; the ledger kernel
 * refuses any apportionment posting into a locked period.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

const PERIOD = { periodStart: "2026-07-01", periodEnd: "2026-09-30" };

async function vatTenant(columns: Record<string, unknown> = {}) {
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

const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function issuedInvoice(t: Tenant, date: string) {
  const c = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Acme LLC",
    customerTrn: "100000000000011",
    date,
    placeOfSupplyEmirate: "dubai",
    lines: [{ description: "Consulting", quantity: 1, unitPrice: 1000, vatRate: 5 }],
  });
  expect(c.status, c.text).toBe(200);
  const s = await t.as.patch(`/api/invoices/${c.body.id}/status`, { status: "sent" });
  expect(s.status, s.text).toBe(200);
}

async function readyReturn(t: Tenant) {
  const gen = await t.as.post(`${base(t)}/vat-returns/generate`, PERIOD);
  expect(gen.status, gen.text).toBe(201);
  const ready = await t.as.post(`/api/vat-returns/${gen.body.id}/ready`, {});
  expect(ready.status, ready.text).toBe(200);
  return gen.body.id as string;
}

/**
 * The return's period_end is stored as 23:59:59.999Z, which is the next UAE day, so a lock
 * through the quarter end alone does not cover it; a lock through the following month end
 * (the normal state once October is closed) does.
 */
async function lock(t: Tenant, lockType: "hard" | "soft", through = "2026-10-31") {
  const { lockPeriod } = await import("../../server/services/month-end.service");
  await lockPeriod(t.company.id, through, t.user.id, { lockType, lockScope: "through" });
}

const submit = (t: Tenant, id: string) =>
  t.as.post(`/api/vat-returns/${id}/submit`, {
    ftaReferenceNumber: "FTA-553",
    filedOn: "2026-10-20",
  });

describe("T-553 VAT filing in a closed period", () => {
  it("records the filing after a hard lock through the period end", async () => {
    const t = await vatTenant();
    await issuedInvoice(t, "2026-08-10");
    const id = await readyReturn(t);
    await lock(t, "hard");
    const sub = await submit(t, id);
    expect(sub.status, sub.text).toBe(200);
    expect(sub.body.status).toBe("filed");
  });

  it("records the filing after a soft lock with no override reason", async () => {
    const t = await vatTenant();
    await issuedInvoice(t, "2026-08-10");
    const id = await readyReturn(t);
    await lock(t, "soft");
    const sub = await submit(t, id);
    expect(sub.status, sub.text).toBe(200);
    expect(sub.body.status).toBe("filed");
  });

  it("records the filing after a hard lock through exactly the quarter end", async () => {
    const t = await vatTenant();
    await issuedInvoice(t, "2026-08-10");
    const id = await readyReturn(t);
    await lock(t, "hard", "2026-09-30");
    const sub = await submit(t, id);
    expect(sub.status, sub.text).toBe(200);
    expect(sub.body.status).toBe("filed");
  });

  it("generates a return for a period that is already locked", async () => {
    const t = await vatTenant();
    await issuedInvoice(t, "2026-08-10");
    await lock(t, "hard");
    const gen = await t.as.post(`${base(t)}/vat-returns/generate`, PERIOD);
    expect(gen.status, gen.text).toBe(201);
    expect(gen.body.status).toBe("draft");
  });

  it("still refuses an apportionment posting into a hard-locked period and leaves the return unchanged", async () => {
    const t = await vatTenant({ partial_exemption_enabled: true });
    // Taxable and exempt supplies so the standard method apportions residual input VAT.
    const s = await t.as.post(`${base(t)}/invoices`, {
      customerName: "Acme LLC",
      customerTrn: "100000000000011",
      date: "2026-07-10",
      placeOfSupplyEmirate: "dubai",
      lines: [
        { description: "Consulting", quantity: 1, unitPrice: 8000, vatRate: 5 },
        {
          description: "Residential rent",
          quantity: 1,
          unitPrice: 2000,
          vatRate: 0,
          vatSupplyType: "exempt",
        },
      ],
    });
    expect(s.status, s.text).toBe(200);
    expect((await t.as.patch(`/api/invoices/${s.body.id}/status`, { status: "sent" })).status).toBe(
      200
    );
    const addBill = async (date: string, n: string, price: number, attr?: string) => {
      const b = await t.as.post(`${base(t)}/bills`, {
        vendor_name: "Supplier LLC",
        vendor_trn: "100000000000029",
        bill_number: n,
        bill_date: date,
        due_date: "2026-12-31",
        ...(attr ? { input_vat_attribution: attr } : {}),
        line_items: [{ description: "Purchase", quantity: 1, unit_price: price, vat_rate: 5 }],
      });
      expect(b.status, b.text).toBe(200);
      expect((await t.as.post(`/api/bills/${b.body.id}/approve`, {})).status).toBe(200);
    };
    // Direct attribution leaves a residual that is apportioned by the period's ratio.
    await addBill("2026-07-11", "B-T553-0", 1000, "taxable");
    await addBill("2026-07-12", "B-T553-x", 400, "exempt");
    await addBill("2026-07-13", "B-T553-1", 2000);
    const id = await readyReturn(t);
    const apportionmentRows = () =>
      h.sql<{ n: string }>(
        `SELECT count(*)::text AS n FROM journal_entries WHERE company_id = $1 AND source = 'vat_partial_exemption'`,
        [t.company.id]
      );
    const [{ n: before }] = await apportionmentRows();
    expect(Number(before)).toBeGreaterThan(0);

    // A late purchase dated inside the period changes the apportionment; then the period closes.
    await addBill("2026-08-20", "B-T553-2", 3000);
    await lock(t, "hard");

    const sub = await submit(t, id);
    expect(sub.status, sub.text).toBe(403);
    expect(sub.body.code).toBe("PERIOD_LOCKED");
    const row = await t.as.get(`/api/vat-returns/${id}`);
    expect(row.body.status).toBe("ready");
    const [{ n: after }] = await apportionmentRows();
    expect(after).toBe(before);
  });
});
