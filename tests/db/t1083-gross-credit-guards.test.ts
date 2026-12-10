/**
 * T-1083 (review): the settlement rule counts only the part of a credit note that reduced A/R
 * (`credited`, net). The write-side guards need the GROSS figure (`creditNoted`): how much of the
 * document has been credited, whether or not the excess went to customer credit 2055.
 * Scenario: invoice 1,050 paid in full, a credit note of 105 (all to 2055), then the payment is
 * reversed, so the invoice is open again (net) while 105 of it is already credited (gross).
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";
import { dubaiDaysAgo, dubaiToday } from "../helpers/dates";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function setup(age = 30) {
  const t = await h.createTenant({ planId: "professional" });
  const c = await t.as.post(`${base(t)}/customer-contacts`, { name: "Acme LLC" });
  expect(c.status, c.text).toBeLessThan(300);
  const r = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Acme LLC",
    contactId: c.body.id,
    placeOfSupplyEmirate: "dubai",
    date: dubaiDaysAgo(age),
    dueDate: dubaiDaysAgo(age - 20),
    lines: [{ description: "Consulting", quantity: 1, unitPrice: 1000, vatRate: 5 }],
  });
  expect(r.status, r.text).toBe(200);
  expect((await t.as.patch(`/api/invoices/${r.body.id}/status`, { status: "sent" })).status).toBe(
    200
  );
  return { t, inv: r.body.id as string, age };
}

async function payAndPartCredit(t: Tenant, inv: string, age = 30) {
  const bank = await accountByCode(t, "1020");
  const p = await t.as.post(`${base(t)}/invoices/${inv}/payments`, {
    date: dubaiDaysAgo(age - 10),
    method: "bank",
    paymentAccountId: bank.id,
    amount: 1050,
  });
  expect(p.status, p.text).toBe(201);
  const cn = await t.as.post(`${base(t)}/invoices/${inv}/credit-note`, {
    date: dubaiDaysAgo(age - 15),
    lines: [{ description: "Credit", quantity: 1, unitPrice: 100, vatRate: 5 }],
  });
  expect(cn.status, cn.text).toBe(201);
  return { paymentId: p.body.payment.id as string, cnId: cn.body.id as string };
}

async function reverse(t: Tenant, paymentId: string) {
  const { reverseInvoicePayment } = await import("../../server/services/invoice-payment.service");
  const out = await reverseInvoicePayment({
    companyId: t.company.id,
    paymentId,
    actorId: t.user.id,
    reason: "Bounced",
  });
  expect(out.reversed).toBe(true);
}

describe("T-1083 gross credit guards after a payment reversal", () => {
  it("credit the rest mirrors only what is not yet credited (945), and customer_credits = GL 2055", async () => {
    const { t, inv } = await setup();
    const { paymentId } = await payAndPartCredit(t, inv);
    await reverse(t, paymentId);
    const rest = await t.as.post(`${base(t)}/invoices/${inv}/credit-note`, {
      date: dubaiDaysAgo(5),
    });
    expect(rest.status, rest.text).toBe(201);
    expect(Math.abs(Number(rest.body.total))).toBe(945);
    const [cc] = await h.sql<{ n: string }>(
      `SELECT COALESCE(SUM(amount),0)::text AS n FROM customer_credits WHERE company_id = $1`,
      [t.company.id]
    );
    const [gl] = await h.sql<{ n: string }>(
      `SELECT COALESCE(SUM(jl.credit - jl.debit),0)::text AS n FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id JOIN accounts a ON a.id = jl.account_id
        WHERE je.company_id = $1 AND je.status = 'posted' AND a.code = '2055'`,
      [t.company.id]
    );
    expect(Number(cc.n)).toBe(Number(gl.n));
    // Everything is now credited: a second full note is refused.
    const again = await t.as.post(`${base(t)}/invoices/${inv}/credit-note`, {
      date: dubaiDaysAgo(4),
    });
    expect(again.status, again.text).toBe(409);
    expect(again.body.code ?? again.body.error?.code ?? again.text).toMatch(/FULLY_CREDITED/);
  });

  it("an invoice that is open again but carries a live credit note cannot be voided", async () => {
    const { t, inv } = await setup();
    const { paymentId } = await payAndPartCredit(t, inv);
    await reverse(t, paymentId);
    const v = await t.as.patch(`/api/invoices/${inv}/status`, { status: "void" });
    expect(v.status, v.text).toBe(409);
    expect(v.text).toMatch(/INVOICE_HAS_CREDITS|credit notes/);
  });

  it("the invoice list still shows the gross amountCredited", async () => {
    const { t, inv } = await setup();
    const { paymentId } = await payAndPartCredit(t, inv);
    await reverse(t, paymentId);
    const list = await t.as.get(`${base(t)}/invoices?all=true`);
    const row = list.body.find((i: { id: string }) => i.id === inv);
    expect(row.amountCredited).toBe(105);
    expect(row.openBalance).toBe(1050);
  });

  it("bad-debt relief is limited to consideration not already credited", async () => {
    const { t, inv, age } = await setup(230);
    const { paymentId } = await payAndPartCredit(t, inv, age);
    await reverse(t, paymentId);
    const w = await t.as.post(`${base(t)}/invoices/${inv}/write-off`, {
      date: dubaiToday(),
      reason: "Insolvency",
    });
    expect(w.status, w.text).toBe(201);
    const claim = await t.as.post(`${base(t)}/vat/bad-debt-relief`, {
      invoiceId: inv,
      claimDate: dubaiToday(),
      writtenOff: true,
      customerNotified: true,
      customerNotifiedAt: dubaiToday(),
    });
    expect(claim.status, claim.text).toBe(201);
    // 1,050 total less 105 already credited = 945 outstanding, of which VAT is 45 (not 50).
    expect(Number(claim.body.outstandingAmount)).toBe(945);
    expect(Number(claim.body.vatAmount)).toBe(45);
  });

  it("no reversal: paid 1,050, note 105, credit the rest = 945, customer_credits = GL 2055", async () => {
    const { t, inv } = await setup();
    await payAndPartCredit(t, inv);
    const rest = await t.as.post(`${base(t)}/invoices/${inv}/credit-note`, {
      date: dubaiDaysAgo(5),
    });
    expect(rest.status, rest.text).toBe(201);
    expect(Math.abs(Number(rest.body.total))).toBe(945);
    const [cc] = await h.sql<{ n: string }>(
      `SELECT COALESCE(SUM(amount),0)::text AS n FROM customer_credits WHERE company_id = $1`,
      [t.company.id]
    );
    const [gl] = await h.sql<{ n: string }>(
      `SELECT COALESCE(SUM(jl.credit - jl.debit),0)::text AS n FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id JOIN accounts a ON a.id = jl.account_id
        WHERE je.company_id = $1 AND je.status = 'posted' AND a.code = '2055'`,
      [t.company.id]
    );
    expect(Number(cc.n)).toBe(Number(gl.n));
    expect(Number(cc.n)).toBe(1050);
  });

  /** Reverse the payment, then apply the note's own 2055 credit back to its invoice. */
  async function reverseAndApplyOwnCredit(t: Tenant, inv: string, age: number) {
    const { paymentId } = await payAndPartCredit(t, inv, age);
    await reverse(t, paymentId);
    const credits = await t.as.get(`${base(t)}/customer-credits`);
    const credit = credits.body.find((x: { sourceType: string }) => x.sourceType === "credit_note");
    const apply = await t.as.post(`${base(t)}/customer-credits/${credit.id}/apply`, {
      invoiceId: inv,
      amount: 105,
    });
    expect(apply.status, apply.text).toBe(201);
  }

  it("a note's own credit applied back to its invoice is counted once in amountCredited (105, not 210)", async () => {
    const { t, inv } = await setup();
    await reverseAndApplyOwnCredit(t, inv, 30);
    const list = await t.as.get(`${base(t)}/invoices?all=true`);
    const row = list.body.find((i: { id: string }) => i.id === inv);
    expect(row.amountCredited).toBe(105);
    expect(row.openBalance).toBe(945);
    const one = await t.as.get(`/api/invoices/${inv}`);
    expect(Number(one.body.settlement.amountCredited)).toBe(105);
    expect(Number(one.body.settlement.amountDue)).toBe(945);
  });

  it("bad-debt relief does not count a note's own applied credit twice (945 outstanding, not 840)", async () => {
    const { t, inv, age } = await setup(230);
    await reverseAndApplyOwnCredit(t, inv, age);
    const w = await t.as.post(`${base(t)}/invoices/${inv}/write-off`, {
      date: dubaiToday(),
      reason: "Insolvency",
    });
    expect(w.status, w.text).toBe(201);
    const claim = await t.as.post(`${base(t)}/vat/bad-debt-relief`, {
      invoiceId: inv,
      claimDate: dubaiToday(),
      writtenOff: true,
      customerNotified: true,
      customerNotifiedAt: dubaiToday(),
    });
    expect(claim.status, claim.text).toBe(201);
    expect(Number(claim.body.outstandingAmount)).toBe(945);
    expect(Number(claim.body.vatAmount)).toBe(45);
  });
});
