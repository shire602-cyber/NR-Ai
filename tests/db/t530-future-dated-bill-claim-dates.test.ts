/**
 * T-530: bill payment, prepayment, expense claim item and claim mark-paid dates are capped at
 * tomorrow (Dubai day). A year typo used to post the journal while A/P aging and cash as of today
 * still showed the bill open (settlement filters on payment_date <= asOf).
 */
import { describe, expect, it } from "vitest";
import { todayDubai } from "@shared/accounting-date";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const farFuture = () => `${Number(todayDubai().slice(0, 4)) + 1}${todayDubai().slice(4)}`;
const inDays = (n: number) =>
  new Date(Date.parse(`${todayDubai()}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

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
    bill_date: todayDubai(),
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
      payment_date: todayDubai(),
      amount: 1000,
      payment_account_id: bank.id,
    });
    expect(ok.status, ok.text).toBeLessThan(300);
    expect(await paymentRows(billId)).toBe(1);
    expect(await gl2010(t)).toBe(glBefore - 100_000);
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
      expense_date: todayDubai(),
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
  });
});
