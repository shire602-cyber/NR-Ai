/**
 * T-112: voiding a bill payment must date the negative 'reversal' bill_payments row with the date
 * the ledger kernel gave the GL reversal (the payment's own date when its period is open, today
 * when it is locked). Before the fix the row was always dated now(), so as-of A/P aging counted the
 * payment but not its reversal while GL 2010 had both, and aging disagreed with the GL.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";
import { dubaiIso } from "../helpers/dates";

const h = useHarness();
const daysAgo = (n: number) => dubaiIso(new Date(Date.now() - n * 86_400_000));
const today = () => dubaiIso(new Date());

/** GL 2010 credit balance (AED) over posted entries dated on or before `asOf`. */
async function gl2010(t: Tenant, asOf: string): Promise<number> {
  const [r] = await h.sql<{ c: string }>(
    `SELECT COALESCE(SUM(ROUND(jl.credit * 100) - ROUND(jl.debit * 100)), 0)::bigint AS c
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND a.code = '2010'
        AND je.date < ($2::date + 1)`,
    [t.company.id, asOf]
  );
  return Number(r.c) / 100;
}

async function agingTotal(t: Tenant, asOf: string): Promise<number> {
  const r = await t.as.get(`/api/companies/${t.company.id}/bills/aging?as_of=${asOf}`);
  expect(r.status, r.text).toBe(200);
  const b = r.body;
  return (
    Number(b.current.amount) +
    Number(b.days_1_30.amount) +
    Number(b.days_31_60.amount) +
    Number(b.days_61_90.amount) +
    Number(b.days_90_plus.amount)
  );
}

async function paidBill(t: Tenant, number: string) {
  const bank = await accountByCode(t, "1020");
  const b = await t.as.post(`/api/companies/${t.company.id}/bills`, {
    vendor_name: "Void Vendor LLC",
    bill_number: number,
    bill_date: daysAgo(60),
    due_date: daysAgo(30),
    line_items: [{ description: "Hosting", quantity: 1, unit_price: 1000, vat_rate: 0 }],
  });
  expect(b.status, b.text).toBe(200);
  const a = await t.as.post(`/api/bills/${b.body.id}/approve`, {});
  expect(a.status, a.text).toBe(200);
  const p = await t.as.post(`/api/bills/${b.body.id}/payments`, {
    payment_date: daysAgo(40),
    amount: 1000,
    payment_account_id: bank.id,
  });
  expect(p.status, p.text).toBeLessThan(300);
  const [row] = await h.sql<{ id: string }>(
    `SELECT id FROM bill_payments WHERE bill_id = $1 AND kind <> 'reversal'`,
    [b.body.id]
  );
  return { billId: b.body.id as string, paymentId: row.id };
}

async function reversalDates(billId: string, paymentId: string) {
  const [row] = await h.sql<{ d: string }>(
    `SELECT to_char(payment_date, 'YYYY-MM-DD') AS d FROM bill_payments
      WHERE bill_id = $1 AND kind = 'reversal' AND reverses_payment_id = $2`,
    [billId, paymentId]
  );
  const [je] = await h.sql<{ d: string }>(
    `SELECT to_char(je.date, 'YYYY-MM-DD') AS d FROM journal_entries je
      WHERE je.company_id = (SELECT company_id FROM vendor_bills WHERE id = $1)
        AND je.entry_kind = 'reversal' AND je.source = 'bill_payment_void' AND je.source_id = $2`,
    [billId, paymentId]
  );
  return { row: row.d, gl: je.d };
}

describe("T-112 bill payment void as-of consistency", () => {
  it("unlocked period: the reversal row is dated like the GL reversal, so aging at an as-of between payment and void equals GL 2010", async () => {
    const t = await h.createTenant();
    const { billId, paymentId } = await paidBill(t, "T112-OPEN");
    const v = await t.as.post(`/api/bills/${billId}/payments/${paymentId}/void`, {
      reason: "Wrong bank account",
    });
    expect(v.status, v.text).toBe(200);

    const dates = await reversalDates(billId, paymentId);
    expect(dates.gl).toBe(daysAgo(40));
    expect(dates.row).toBe(dates.gl);

    const asOf = daysAgo(20);
    const glAp = await gl2010(t, asOf);
    expect(glAp).toBe(1000);
    expect(await agingTotal(t, asOf)).toBeCloseTo(glAp, 2);
    // And today, after the void, nothing differs either.
    expect(await agingTotal(t, today())).toBeCloseTo(await gl2010(t, today()), 2);
  });

  it("locked payment period: the GL reversal and the row both land on today", async () => {
    const t = await h.createTenant();
    const { billId, paymentId } = await paidBill(t, "T112-LOCK");
    const { lockPeriod } = await import("../../server/services/month-end.service");
    await lockPeriod(t.company.id, daysAgo(35), t.user.id, { lockType: "hard" });
    const v = await t.as.post(`/api/bills/${billId}/payments/${paymentId}/void`, {
      reason: "Wrong bank account",
    });
    expect(v.status, v.text).toBe(200);

    const dates = await reversalDates(billId, paymentId);
    expect(dates.gl).toBe(today());
    expect(dates.row).toBe(dates.gl);

    const asOf = daysAgo(20);
    const glAp = await gl2010(t, asOf);
    expect(glAp).toBe(0);
    expect(await agingTotal(t, asOf)).toBeCloseTo(glAp, 2);
    expect(await agingTotal(t, today())).toBeCloseTo(await gl2010(t, today()), 2);
  });
});
