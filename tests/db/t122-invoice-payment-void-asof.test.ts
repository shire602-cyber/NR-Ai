/**
 * T-122: voiding an invoice payment must keep as-of A/R aging tied to GL 1040. With the payment's
 * period open the kernel back-dates the GL reversal to the payment date, so deleting the settlement
 * row ties. With the period LOCKED the GL reversal lands today; deleting the row made aging at an
 * as-of between the payment and the void show the invoice open while GL 1040 had it settled. The
 * fix leaves the payment and adds a negative 'payment_reversal' invoice_payments row dated like
 * the GL reversal (the A/P twin is T-112).
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";
import { dubaiIso } from "../helpers/dates";

const h = useHarness();
const daysAgo = (n: number) => dubaiIso(new Date(Date.now() - n * 86_400_000));
const today = () => dubaiIso(new Date());

/** GL 1040 debit balance (AED) over posted entries dated on or before `asOf`. */
async function gl1040(t: Tenant, asOf: string): Promise<number> {
  const [r] = await h.sql<{ c: string }>(
    `SELECT COALESCE(SUM(ROUND(jl.debit * 100) - ROUND(jl.credit * 100)), 0)::bigint AS c
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND a.code = '1040'
        AND je.date < ($2::date + 1)`,
    [t.company.id, asOf]
  );
  return Number(r.c) / 100;
}

async function agingTotal(t: Tenant, asOf: string): Promise<number> {
  const r = await t.as.get(`/api/companies/${t.company.id}/reports/aged-receivables?asOf=${asOf}`);
  expect(r.status, r.text).toBe(200);
  return Number(r.body.totals.total);
}

async function paidInvoice(t: Tenant, paymentDaysAgo = 40) {
  const bank = await accountByCode(t, "1020");
  const c = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
    customerName: "Void Customer LLC",
    date: daysAgo(60),
    dueDate: daysAgo(30),
    lines: [{ description: "Consulting", quantity: 1, unitPrice: 1000, vatRate: 5 }],
  });
  expect(c.status, c.text).toBe(200);
  const s = await t.as.patch(`/api/invoices/${c.body.id}/status`, { status: "sent" });
  expect(s.status, s.text).toBe(200);
  const p = await t.as.post(`/api/companies/${t.company.id}/invoices/${c.body.id}/payments`, {
    date: daysAgo(paymentDaysAgo),
    method: "bank",
    paymentAccountId: bank.id,
    amount: 1050,
  });
  expect(p.status, p.text).toBe(201);
  return { invoiceId: c.body.id as string, paymentId: p.body.payment.id as string };
}

async function voidPayment(t: Tenant, paymentId: string, date?: string) {
  const { reverseInvoicePayment } = await import("../../server/services/invoice-payment.service");
  const out = await reverseInvoicePayment({
    companyId: t.company.id,
    paymentId,
    actorId: t.user.id,
    reason: "Wrong bank account",
    ...(date ? { date } : {}),
  });
  expect(out.reversed).toBe(true);
}

async function glReversalDate(invoiceId: string) {
  const [je] = await h.sql<{ d: string }>(
    `SELECT to_char(je.date, 'YYYY-MM-DD') AS d FROM journal_entries je
      WHERE je.entry_kind = 'reversal' AND je.source = 'payment_reversal' AND je.source_id = $1`,
    [invoiceId]
  );
  return je.d;
}

describe("T-122 invoice payment void as-of consistency", () => {
  it("unlocked period: as-of aging between payment and void equals GL 1040, and today too", async () => {
    const t = await h.createTenant();
    const { invoiceId, paymentId } = await paidInvoice(t);
    await voidPayment(t, paymentId);
    expect(await glReversalDate(invoiceId)).toBe(daysAgo(40));

    const asOf = daysAgo(20);
    expect(await gl1040(t, asOf)).toBe(1050);
    expect(await agingTotal(t, asOf)).toBeCloseTo(await gl1040(t, asOf), 2);
    expect(await agingTotal(t, today())).toBeCloseTo(await gl1040(t, today()), 2);
  });

  it("locked payment period: the GL reversal is dated today and aging as-of between payment and void still equals GL 1040", async () => {
    const t = await h.createTenant();
    const { invoiceId, paymentId } = await paidInvoice(t);
    const { lockPeriod } = await import("../../server/services/month-end.service");
    await lockPeriod(t.company.id, daysAgo(35), t.user.id, { lockType: "hard" });
    await voidPayment(t, paymentId);
    expect(await glReversalDate(invoiceId)).toBe(today());

    const between = daysAgo(20);
    expect(await gl1040(t, between)).toBe(0);
    expect(await agingTotal(t, between)).toBeCloseTo(await gl1040(t, between), 2);
    expect(await agingTotal(t, today())).toBeCloseTo(await gl1040(t, today()), 2);
    expect(await gl1040(t, today())).toBe(1050);

    // The invoice is open again today, and a second void is a no-op.
    const [inv] = await h.sql<{ status: string }>(`SELECT status FROM invoices WHERE id = $1`, [
      invoiceId,
    ]);
    expect(inv.status).not.toBe("paid");
    const { reverseInvoicePayment } = await import("../../server/services/invoice-payment.service");
    const again = await reverseInvoicePayment({
      companyId: t.company.id,
      paymentId,
      actorId: t.user.id,
      reason: "Again",
    });
    expect(again.reversed).toBe(false);
    const [n] = await h.sql<{ n: string }>(
      `SELECT count(*)::text AS n FROM invoice_payments WHERE invoice_id = $1`,
      [invoiceId]
    );
    expect(Number(n.n)).toBe(2);
  });
  it("an explicit void date: the receipt is kept, aging ties to GL 1040 before and after that date", async () => {
    const t = await h.createTenant();
    const { invoiceId, paymentId } = await paidInvoice(t);
    await voidPayment(t, paymentId, daysAgo(10));
    expect(await glReversalDate(invoiceId)).toBe(daysAgo(10));
    for (const asOf of [daysAgo(20), daysAgo(10), daysAgo(5), today()]) {
      expect(await agingTotal(t, asOf), asOf).toBeCloseTo(await gl1040(t, asOf), 2);
    }
    expect(await gl1040(t, daysAgo(20))).toBe(0);
    expect(await gl1040(t, daysAgo(5))).toBe(1050);
  });

  it("a kept voided receipt no longer sets the VAT tax point", async () => {
    const t = await h.createTenant();
    // The receipt predates the invoice, so while it stands it is the tax point.
    const { invoiceId, paymentId } = await paidInvoice(t, 70);
    const taxPoint = async () => {
      const { salesTaxPointSql } = await import("../../server/tax/sales-tax-point");
      const [r] = await h.sql<{ d: string }>(
        `SELECT (${salesTaxPointSql("si")})::text AS d FROM invoices si WHERE si.id = $1`,
        [invoiceId]
      );
      return r.d;
    };
    expect(await taxPoint()).toBe(daysAgo(70));
    await voidPayment(t, paymentId, today());
    const [n] = await h.sql<{ n: string }>(
      `SELECT count(*)::text AS n FROM invoice_payments WHERE invoice_id = $1`,
      [invoiceId]
    );
    expect(Number(n.n)).toBe(2);
    expect(await taxPoint()).toBe(daysAgo(60));
  });

  it("payment_reversal is a reserved method on the invoice route and the public API", async () => {
    const t = await h.createTenant();
    const { invoiceId, paymentId } = await paidInvoice(t);
    await voidPayment(t, paymentId); // open again, so only the method guard can refuse
    const bank = await accountByCode(t, "1020");
    const before = await h.sql<{ n: string }>(`SELECT count(*)::text AS n FROM invoice_payments`);
    const r = await t.as.post(`/api/companies/${t.company.id}/invoices/${invoiceId}/payments`, {
      date: daysAgo(10),
      method: "payment_reversal",
      paymentAccountId: bank.id,
      amount: 1,
    });
    expect(r.status, r.text).toBe(422);
    expect(r.body.code).toBe("PAYMENT_METHOD_RESERVED");
    const k = await t.as.post(`/api/companies/${t.company.id}/api-keys`, {
      name: "T122",
      scopes: ["write:payments"],
    });
    expect(k.status, k.text).toBe(201);
    const v1 = await h.anon.post(
      `/api/v1/invoices/${invoiceId}/payments`,
      { date: daysAgo(10), method: "payment_reversal", paymentAccountId: bank.id, amount: 1 },
      { token: null, headers: { Authorization: `ApiKey ${k.body.key}` } }
    );
    // The public API only accepts its own method enum, so the body is refused before the service.
    expect(v1.status, v1.text).toBe(400);
    const after = await h.sql<{ n: string }>(`SELECT count(*)::text AS n FROM invoice_payments`);
    expect(after[0].n).toBe(before[0].n);
  });
});
