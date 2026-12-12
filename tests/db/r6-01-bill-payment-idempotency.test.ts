/**
 * R6-01: POST /api/bills/:id/payments honours an optional Idempotency-Key. A repeat (double-click,
 * retry after a lost response, concurrent duplicate) posts exactly one payment and one journal and
 * replays the first response; a different key posts a second payment.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";
import { dubaiIso } from "../helpers/dates";

const h = useHarness();
const today = () => dubaiIso(new Date());

async function approvedBill(t: Tenant, number: string, unitPrice = 1000) {
  const b = await t.as.post(`/api/companies/${t.company.id}/bills`, {
    vendor_name: "Idem Vendor LLC",
    bill_number: number,
    bill_date: today(),
    due_date: today(),
    line_items: [{ description: "Hosting", quantity: 1, unit_price: unitPrice, vat_rate: 0 }],
  });
  expect(b.status, b.text).toBe(200);
  const a = await t.as.post(`/api/bills/${b.body.id}/approve`, {});
  expect(a.status, a.text).toBe(200);
  return b.body.id as string;
}

async function counts(billId: string) {
  const [p] = await h.sql<{ n: string }>(
    `SELECT count(*)::int AS n FROM bill_payments WHERE bill_id = $1 AND kind = 'payment'`,
    [billId]
  );
  const [j] = await h.sql<{ n: string }>(
    `SELECT count(*)::int AS n FROM journal_entries je
      JOIN bill_payments bp ON je.source_id::text = bp.id::text
     WHERE bp.bill_id = $1 AND je.source = 'bill_payment'`,
    [billId]
  );
  return { payments: Number(p.n), journals: Number(j.n) };
}

describe("R6-01 bill payment idempotency", () => {
  it("replays a repeat with the same key: one payment, one journal", async () => {
    const t = await h.createTenant();
    const bank = await accountByCode(t, "1020");
    const billId = await approvedBill(t, "R601-A");
    const body = { payment_date: today(), amount: 300, payment_account_id: bank.id };
    const opts = { headers: { "Idempotency-Key": "r601-key-0001" } };
    const first = await t.as.post(`/api/bills/${billId}/payments`, body, opts);
    expect(first.status, first.text).toBe(200);
    const second = await t.as.post(`/api/bills/${billId}/payments`, body, opts);
    expect(second.status, second.text).toBe(200);
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    expect(second.body.payment.id).toBe(first.body.payment.id);
    expect(second.body.journal_entry_id).toBe(first.body.journal_entry_id);
    expect(second.body.amount_paid).toBe(first.body.amount_paid);
    expect(await counts(billId)).toEqual({ payments: 1, journals: 1 });
  });

  it("a different key posts a second payment", async () => {
    const t = await h.createTenant();
    const bank = await accountByCode(t, "1020");
    const billId = await approvedBill(t, "R601-B");
    const body = { payment_date: today(), amount: 300, payment_account_id: bank.id };
    const a = await t.as.post(`/api/bills/${billId}/payments`, body, {
      headers: { "Idempotency-Key": "r601-key-0002" },
    });
    const b = await t.as.post(`/api/bills/${billId}/payments`, body, {
      headers: { "Idempotency-Key": "r601-key-0003" },
    });
    expect(a.status, a.text).toBe(200);
    expect(b.status, b.text).toBe(200);
    expect(b.body.payment.id).not.toBe(a.body.payment.id);
    expect(await counts(billId)).toEqual({ payments: 2, journals: 2 });
  });

  it("concurrent duplicates with one key post exactly once", async () => {
    const t = await h.createTenant();
    const bank = await accountByCode(t, "1020");
    const billId = await approvedBill(t, "R601-C");
    const body = { payment_date: today(), amount: 1000, payment_account_id: bank.id };
    const opts = { headers: { "Idempotency-Key": "r601-key-0004" } };
    const rs = await Promise.all(
      Array.from({ length: 5 }, () => t.as.post(`/api/bills/${billId}/payments`, body, opts))
    );
    for (const r of rs) expect(r.status, r.text).toBe(200);
    expect(new Set(rs.map((r) => r.body.payment.id)).size).toBe(1);
    expect(await counts(billId)).toEqual({ payments: 1, journals: 1 });
  });

  it("a repeat after the bill is fully paid still replays; a key reused with another amount is 409", async () => {
    const t = await h.createTenant();
    const bank = await accountByCode(t, "1020");
    const billId = await approvedBill(t, "R601-D");
    const body = { payment_date: today(), amount: 1000, payment_account_id: bank.id };
    const opts = { headers: { "Idempotency-Key": "r601-key-0005" } };
    expect((await t.as.post(`/api/bills/${billId}/payments`, body, opts)).status).toBe(200);
    const again = await t.as.post(`/api/bills/${billId}/payments`, body, opts);
    expect(again.status, again.text).toBe(200);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    const other = await t.as.post(`/api/bills/${billId}/payments`, { ...body, amount: 500 }, opts);
    expect(other.status, other.text).toBe(409);
    expect(await counts(billId)).toEqual({ payments: 1, journals: 1 });
  });

  it("rejects a malformed key with 400", async () => {
    const t = await h.createTenant();
    const bank = await accountByCode(t, "1020");
    const billId = await approvedBill(t, "R601-E");
    const r = await t.as.post(
      `/api/bills/${billId}/payments`,
      { payment_date: today(), amount: 1000, payment_account_id: bank.id },
      { headers: { "Idempotency-Key": "bad key!" } }
    );
    expect(r.status, r.text).toBe(400);
    expect(await counts(billId)).toEqual({ payments: 0, journals: 0 });
  });
});
