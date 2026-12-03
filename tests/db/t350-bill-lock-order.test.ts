/**
 * T-350: applyPrepayment / applyDebitNote lock the bill row first (then the prepayment / debit
 * note), the same order voidBillPayment uses, so a concurrent apply and payment void cannot
 * deadlock. The concurrent case needs real Postgres (skipped on PGlite); the sequential case
 * checks the behaviour is unchanged.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();
const date = "2026-01-20";
const TRN = "100222333400003";
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

const tenant = () =>
  h.createTenant({
    companyColumns: {
      trn_vat_number: "100000000000003",
      emirate: "dubai",
      vat_filing_frequency: "Quarterly",
      vat_period_start_month: 1,
    },
  });

async function setup(t: Tenant) {
  // Bills resolve the vendor by TRN, so every setup() on one tenant shares this vendor (a repeat
  // create is a 409 duplicate).
  const v = await t.as.post(`${base(t)}/vendors`, { name: "Lock Vendor", trn: TRN });
  expect([200, 201, 409], v.text).toContain(v.status);
  const bank = await accountByCode(t, "1020");
  const b = await t.as.post(`${base(t)}/bills`, {
    vendor_name: "Lock Vendor",
    vendor_trn: TRN,
    bill_number: `B-${Math.random().toString(36).slice(2, 8)}`,
    bill_date: date,
    due_date: "2026-12-31",
    line_items: [{ description: "Supplies", quantity: 1, unit_price: 1000, vat_rate: 5 }],
  });
  expect(b.status, b.text).toBe(200);
  const a = await t.as.post(`/api/bills/${b.body.id}/approve`, {});
  expect(a.status, a.text).toBe(200);
  const p = await t.as.post(`/api/bills/${b.body.id}/payments`, {
    payment_date: date,
    amount: 100,
    payment_account_id: bank.id,
  });
  expect(p.status, p.text).toBeLessThan(300);
  const [pay] = await h.sql<{ id: string }>(
    `SELECT id FROM bill_payments WHERE bill_id = $1 AND kind <> 'reversal'`,
    [b.body.id]
  );
  const [bill] = await h.sql<{ vendor_id: string }>(
    `SELECT vendor_id FROM vendor_bills WHERE id = $1`,
    [b.body.id]
  );
  const cash = await accountByCode(t, "1010");
  const [pre] = await h.sql<{ id: string }>(
    `INSERT INTO vendor_prepayments (company_id, vendor_id, vendor_name, payment_date, currency,
        exchange_rate, amount, payment_account_id)
     VALUES ($1,$2,'Lock Vendor',$3,'AED',1,50,$4) RETURNING id`,
    [t.company.id, bill.vendor_id, date, cash.id]
  );
  return { billId: b.body.id as string, paymentId: pay.id, preId: pre.id };
}

const applyPre = (t: Tenant, preId: string, billId: string) =>
  t.as.post(`${base(t)}/vendor-prepayments/${preId}/apply`, {
    bill_id: billId,
    amount: 20,
    date,
  });

describe("T-350 bill lock order", () => {
  it("sequential: apply prepayment, apply debit note and void a payment all succeed", async () => {
    const t = await tenant();
    const s = await setup(t);
    const ap = await applyPre(t, s.preId, s.billId);
    expect(ap.status, ap.text).toBe(200);
    const dn = await t.as.post(`${base(t)}/debit-notes`, {
      bill_id: s.billId,
      note_date: date,
      reason: "Return",
      lines: [{ description: "Return", amount: 100, vat_rate: 5 }],
    });
    expect([200, 201], dn.text).toContain(dn.status);
    const ad = await t.as.post(`${base(t)}/debit-notes/${dn.body.id}/apply`, {
      bill_id: s.billId,
      amount: 5,
      date,
    });
    expect(ad.status, ad.text).toBe(200);
    const v = await t.as.post(`/api/bills/${s.billId}/payments/${s.paymentId}/void`, {});
    expect(v.status, v.text).toBe(200);
  });

  it("a missing prepayment on a real bill is still a 404", async () => {
    const t = await tenant();
    const s = await setup(t);
    const r = await applyPre(t, "00000000-0000-4000-8000-000000000001", s.billId);
    expect(r.status, r.text).toBe(404);
  });

  it("sequential: voiding a prepayment application frees it for another bill", async () => {
    const t = await tenant();
    const a = await setup(t);
    const b = await setup(t);
    const ap = await applyPre(t, a.preId, a.billId);
    expect(ap.status, ap.text).toBe(200);
    const [row] = await h.sql<{ id: string }>(
      `SELECT id FROM bill_payments WHERE bill_id = $1 AND kind = 'prepayment' AND status = 'active'`,
      [a.billId]
    );
    const vd = await t.as.post(`/api/bills/${a.billId}/payments/${row.id}/void`, {});
    expect(vd.status, vd.text).toBe(200);
    const ap2 = await applyPre(t, a.preId, b.billId);
    expect(ap2.status, ap2.text).toBe(200);
    const [pre] = await h.sql<{ amount_applied: string }>(
      `SELECT amount_applied FROM vendor_prepayments WHERE id = $1`,
      [a.preId]
    );
    expect(Number(pre.amount_applied)).toBe(20);
  });

  it("concurrent: void a prepayment application while applying the same prepayment to another bill", async (ctx) => {
    if (!h.concurrencySupported) ctx.skip();
    const t = await tenant();
    for (let i = 0; i < 4; i++) {
      const a = await setup(t);
      const b = await setup(t);
      const first = await applyPre(t, a.preId, a.billId);
      expect(first.status, first.text).toBe(200);
      const [row] = await h.sql<{ id: string }>(
        `SELECT id FROM bill_payments WHERE bill_id = $1 AND kind = 'prepayment' AND status = 'active'`,
        [a.billId]
      );
      const [vd, ap] = await Promise.all([
        t.as.post(`/api/bills/${a.billId}/payments/${row.id}/void`, {}),
        applyPre(t, a.preId, b.billId),
      ]);
      expect([200, 409], vd.text).toContain(vd.status);
      expect([200, 409], ap.text).toContain(ap.status);
      expect(vd.text).not.toMatch(/deadlock/i);
      expect(ap.text).not.toMatch(/deadlock/i);
      const [pre] = await h.sql<{ amount_applied: string }>(
        `SELECT amount_applied FROM vendor_prepayments WHERE id = $1`,
        [a.preId]
      );
      const active = await h.sql<{ amount: string }>(
        `SELECT amount FROM bill_payments WHERE kind = 'prepayment' AND status = 'active' AND source_document_id = $1`,
        [a.preId]
      );
      const sum = active.reduce((n, r) => n + Number(r.amount), 0);
      expect(Number(pre.amount_applied)).toBe(sum);
    }
  }, 90_000);
});
