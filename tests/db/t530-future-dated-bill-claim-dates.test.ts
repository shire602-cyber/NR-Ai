/**
 * T-530: bill payment, prepayment, expense claim item and claim mark-paid dates are capped at
 * tomorrow (Dubai day). A year typo used to post the journal while A/P aging and cash as of today
 * still showed the bill open (settlement filters on payment_date <= asOf).
 */
import { describe, expect, it } from "vitest";
import { uaeToday } from "@shared/uae-date";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const farFuture = () => `${Number(uaeToday().slice(0, 4)) + 1}${uaeToday().slice(4)}`;
const inDays = (n: number) =>
  new Date(Date.parse(`${uaeToday()}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

async function gl2010(t: Tenant): Promise<number> {
  const [r] = await h.sql<{ c: string }>(
    `SELECT COALESCE(SUM(ROUND(jl.credit * 100) - ROUND(jl.debit * 100)), 0)::bigint AS c
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND a.code = '2010'`,
    [t.company.id]
  );
  return Number(r.c);
}

async function approvedBill(t: Tenant, number: string): Promise<string> {
  const b = await t.as.post(`${base(t)}/bills`, {
    vendor_name: "Cap Vendor LLC",
    bill_number: number,
    bill_date: uaeToday(),
    due_date: inDays(30),
    line_items: [{ description: "Hosting", quantity: 1, unit_price: 1000, vat_rate: 0 }],
  });
  expect(b.status, b.text).toBe(200);
  const a = await t.as.post(`/api/bills/${b.body.id}/approve`, {});
  expect(a.status, a.text).toBe(200);
  return b.body.id as string;
}

const paymentRows = async (billId: string) =>
  Number(
    (
      await h.sql<{ n: number }>(
        `SELECT COUNT(*)::int AS n FROM bill_payments WHERE bill_id = $1`,
        [billId]
      )
    )[0].n
  );

describe("T-530 future-dated bill and claim dates", () => {
  it("refuses a bill payment a year ahead, then posts one dated today", async () => {
    const t = await h.createTenant();
    const bank = await accountByCode(t, "1020");
    const billId = await approvedBill(t, "T530-1");
    const glBefore = await gl2010(t);
    const bad = await t.as.post(`/api/bills/${billId}/payments`, {
      payment_date: farFuture(),
      amount: 1000,
      payment_account_id: bank.id,
    });
    expect(bad.status, bad.text).toBe(400);
    expect(bad.body.code).toBe("VALIDATION_ERROR");
    expect(await paymentRows(billId)).toBe(0);
    expect(await gl2010(t)).toBe(glBefore);
    const [bill] = await h.sql<{ status: string }>(
      `SELECT status FROM vendor_bills WHERE id = $1`,
      [billId]
    );
    expect(bill.status).not.toBe("paid");

    const ok = await t.as.post(`/api/bills/${billId}/payments`, {
      payment_date: uaeToday(),
      amount: 1000,
      payment_account_id: bank.id,
    });
    expect(ok.status, ok.text).toBeLessThan(300);
    expect(await paymentRows(billId)).toBe(1);
    expect(await gl2010(t)).toBe(glBefore - 100_000);
  });

  it("accepts tomorrow and refuses the day after tomorrow on a bill payment", async () => {
    const t = await h.createTenant();
    const bank = await accountByCode(t, "1020");
    const billId = await approvedBill(t, "T530-B");
    const bad = await t.as.post(`/api/bills/${billId}/payments`, {
      payment_date: inDays(2),
      amount: 400,
      payment_account_id: bank.id,
    });
    expect(bad.status, bad.text).toBe(400);
    expect(bad.body.code).toBe("VALIDATION_ERROR");
    expect(await paymentRows(billId)).toBe(0);
    const ok = await t.as.post(`/api/bills/${billId}/payments`, {
      payment_date: inDays(1),
      amount: 400,
      payment_account_id: bank.id,
    });
    expect(ok.status, ok.text).toBeLessThan(300);
    expect(await paymentRows(billId)).toBe(1);
  });

  it("refuses a year-ahead date when applying a prepayment or a debit note", async () => {
    const t = await h.createTenant();
    const cash = await accountByCode(t, "1010");
    const billId = await approvedBill(t, "T530-A");
    const pre = await t.as.post(`${base(t)}/vendor-prepayments`, {
      vendor_name: "Cap Vendor LLC",
      payment_date: uaeToday(),
      amount: 500,
      payment_account_id: cash.id,
    });
    expect(pre.status, pre.text).toBeLessThan(300);
    const dn = await t.as.post(`${base(t)}/debit-notes`, {
      bill_id: billId,
      vendor_name: "Cap Vendor LLC",
      note_date: uaeToday(),
      reason: "Returned",
      lines: [{ description: "Widget", amount: 200, vat_rate: 0, quantity: 1 }],
    });
    expect(dn.status, dn.text).toBeLessThan(300);
    const noteId = (dn.body.debitNote ?? dn.body.debit_note ?? dn.body).id as string;
    const glBefore = await gl2010(t);
    const rowsBefore = await paymentRows(billId);
    for (const url of [
      `${base(t)}/vendor-prepayments/${pre.body.id}/apply`,
      `${base(t)}/debit-notes/${noteId}/apply`,
    ]) {
      const bad = await t.as.post(url, { bill_id: billId, amount: 100, date: farFuture() });
      expect(bad.status, bad.text).toBe(400);
      expect(bad.body.code).toBe("VALIDATION_ERROR");
    }
    expect(await paymentRows(billId)).toBe(rowsBefore);
    expect(await gl2010(t)).toBe(glBefore);
    const late = await t.as.post(`${base(t)}/debit-notes`, {
      vendor_name: "Cap Vendor LLC",
      note_date: farFuture(),
      reason: "Typo",
      lines: [{ description: "Widget", amount: 10, vat_rate: 0, quantity: 1 }],
    });
    expect(late.status, late.text).toBe(400);
  });

  it("refuses a vendor prepayment a year ahead", async () => {
    const t = await h.createTenant();
    const cash = await accountByCode(t, "1010");
    const bad = await t.as.post(`${base(t)}/vendor-prepayments`, {
      vendor_name: "Cap Vendor LLC",
      payment_date: farFuture(),
      amount: 500,
      payment_account_id: cash.id,
    });
    expect(bad.status, bad.text).toBe(400);
    expect(bad.body.code).toBe("VALIDATION_ERROR");
    const [n] = await h.sql<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM vendor_prepayments WHERE company_id = $1`,
      [t.company.id]
    );
    expect(n.n).toBe(0);
  });

  it("refuses an expense claim item and a mark-paid a year ahead", async () => {
    const t = await h.createTenant();
    const item = {
      expense_date: uaeToday(),
      category: "Travel",
      description: "Taxi",
      amount: 100,
      vat_amount: 5,
      has_tax_invoice: true,
    };
    const url = `${base(t)}/expense-claims`;
    const badItem = await t.as.post(url, {
      title: "Future item",
      items: [{ ...item, expense_date: farFuture() }],
    });
    expect(badItem.status, badItem.text).toBe(400);
    expect(badItem.body.code).toBe("VALIDATION_ERROR");
    const [made] = await h.sql<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM expense_claims WHERE company_id = $1`,
      [t.company.id]
    );
    expect(made.n).toBe(0);

    const c = await t.as.post(url, { title: "Claim", items: [item] });
    expect(c.status, c.text).toBe(200);
    expect((await t.as.post(`/api/expense-claims/${c.body.id}/submit`, {})).status).toBe(200);
    expect((await t.as.post(`/api/expense-claims/${c.body.id}/approve`, {})).status).toBe(200);
    const bad = await t.as.post(`/api/expense-claims/${c.body.id}/mark-paid`, {
      payment_date: farFuture(),
    });
    expect(bad.status, bad.text).toBe(400);
    expect(bad.body.code).toBe("VALIDATION_ERROR");
    const [row] = await h.sql<{ status: string }>(
      `SELECT status FROM expense_claims WHERE id = $1`,
      [c.body.id]
    );
    expect(row.status).toBe("approved");

    const d = await t.as.post(url, { title: "Draft", items: [item] });
    expect(d.status, d.text).toBe(200);
    const patch = await t.as.patch(`/api/expense-claims/${d.body.id}`, {
      items: [{ ...item, expense_date: farFuture() }],
    });
    expect(patch.status, patch.text).toBe(400);
    expect(patch.body.code).toBe("VALIDATION_ERROR");
  });
});
