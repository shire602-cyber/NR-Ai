process.env.DB_POOL_MAX = process.env.DB_POOL_MAX || "6";

/**
 * T-523: parallel payments on one invoice or bill cannot double-pay. Simultaneous POSTs of the
 * full balance yield exactly one success and one refusal; simultaneous partial payments stop at
 * the balance. The settlement reader and the GL control accounts (1040 / 2010) agree afterwards.
 * Needs real Postgres (a single PGlite connection serialises the requests), so it skips there.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { payableOpenSql, receivableOpenSql } from "../../server/reporting/settlement";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function issuedInvoice(t: Tenant) {
  const c = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Race Customer LLC",
    date: "2026-10-01",
    dueDate: "2026-10-31",
    currency: "AED",
    lines: [
      {
        description: "Consulting",
        quantity: 1,
        unitPrice: 1000,
        vatRate: 0,
        vatSupplyType: "zero_rated",
      },
    ],
  });
  expect(c.status, c.text).toBe(200);
  const s = await t.as.patch(`/api/invoices/${c.body.id}/status`, { status: "sent" });
  expect(s.status, s.text).toBe(200);
  return c.body.id as string;
}

async function approvedBill(t: Tenant) {
  const c = await t.as.post(`${base(t)}/bills`, {
    vendor_name: "Race Vendor LLC",
    bill_number: `B-${randomUUID().slice(0, 6)}`,
    bill_date: "2026-10-01",
    due_date: "2026-10-31",
    line_items: [{ description: "Service", quantity: 1, unit_price: 1000, vat_rate: 0 }],
  });
  expect(c.status, c.text).toBe(200);
  const a = await t.as.post(`/api/bills/${c.body.id}/approve`, {});
  expect(a.status, a.text).toBe(200);
  return c.body.id as string;
}

async function glNet(t: Tenant, code: string): Promise<number> {
  const [r] = await h.sql<{ n: string }>(
    `SELECT COALESCE(SUM(ROUND(jl.debit * 100) - ROUND(jl.credit * 100)), 0)::bigint AS n
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND a.code = $2`,
    [t.company.id, code]
  );
  return Number(r.n) / 100;
}

async function invoiceState(id: string) {
  const [r] = await h.sql<{ open: string; status: string; payments: string }>(
    `SELECT ${receivableOpenSql("i")}::text AS open, i.status,
            (SELECT COUNT(*) FROM invoice_payments p WHERE p.invoice_id = i.id)::text AS payments
       FROM invoices i WHERE i.id = $1`,
    [id]
  );
  return { open: Number(r.open), status: r.status, payments: Number(r.payments) };
}

async function billState(id: string) {
  const [r] = await h.sql<{ open: string; status: string; payments: string }>(
    `SELECT ${payableOpenSql("b")}::text AS open, b.status,
            (SELECT COUNT(*) FROM bill_payments p WHERE p.bill_id = b.id)::text AS payments
       FROM vendor_bills b WHERE b.id = $1`,
    [id]
  );
  return { open: Number(r.open), status: r.status, payments: Number(r.payments) };
}

const ok = (s: number) => s >= 200 && s < 300;

describe("T-523 concurrent payments cannot double-pay", () => {
  it("two simultaneous full payments on an invoice: one succeeds, one is refused", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const t = await h.createTenant({ name: "T523 invoice" });
    const bank = await accountByCode(t, "1020");
    const id = await issuedInvoice(t);
    const pay = () =>
      t.as.post(`${base(t)}/invoices/${id}/payments`, {
        amount: 1000,
        date: "2026-10-10",
        paymentAccountId: bank.id,
      });
    const res = await Promise.all([pay(), pay()]);
    expect(
      res.filter((r) => ok(r.status)),
      JSON.stringify(res.map((r) => r.text))
    ).toHaveLength(1);
    const refused = res.filter((r) => !ok(r.status));
    expect(refused).toHaveLength(1);
    expect([409, 422]).toContain(refused[0].status);

    const s = await invoiceState(id);
    expect(s.payments).toBe(1);
    expect(s.status).toBe("paid");
    expect(s.open).toBe(0);
    expect(await glNet(t, "1040")).toBe(0);
  });

  it("two simultaneous full payments on a bill: one succeeds, one is refused", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const t = await h.createTenant({ name: "T523 bill" });
    const bank = await accountByCode(t, "1020");
    const id = await approvedBill(t);
    const pay = () =>
      t.as.post(`/api/bills/${id}/payments`, {
        payment_date: "2026-10-10",
        amount: 1000,
        payment_account_id: bank.id,
      });
    const res = await Promise.all([pay(), pay()]);
    expect(
      res.filter((r) => ok(r.status)),
      JSON.stringify(res.map((r) => r.text))
    ).toHaveLength(1);
    const refused = res.filter((r) => !ok(r.status));
    expect(refused).toHaveLength(1);
    expect([409, 422]).toContain(refused[0].status);

    const s = await billState(id);
    expect(s.payments).toBe(1);
    expect(s.open).toBe(0);
    expect(await glNet(t, "2010")).toBe(0);
  });

  it("three simultaneous 400.00 payments on a 1000.00 invoice: exactly two succeed", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const t = await h.createTenant({ name: "T523 partial" });
    const bank = await accountByCode(t, "1020");
    const id = await issuedInvoice(t);
    const pay = () =>
      t.as.post(`${base(t)}/invoices/${id}/payments`, {
        amount: 400,
        date: "2026-10-10",
        paymentAccountId: bank.id,
      });
    const res = await Promise.all([pay(), pay(), pay()]);
    expect(
      res.filter((r) => ok(r.status)),
      JSON.stringify(res.map((r) => r.text))
    ).toHaveLength(2);
    for (const r of res.filter((x) => !ok(x.status))) expect([409, 422]).toContain(r.status);

    const s = await invoiceState(id);
    expect(s.payments).toBe(2);
    expect(s.status).not.toBe("paid");
    expect(s.open).toBe(200);
    // GL 1040 (receivable) still holds the 200.00 open balance: ties to the settlement reader.
    expect(await glNet(t, "1040")).toBe(200);
  });
});
