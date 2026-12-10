/**
 * T-1083: an invoice is paid, then credited by a credit note whose credit goes to account 2055
 * (customer credit balances, because the invoice had nothing left to reduce), and then the payment
 * is reversed. The ledger then carries the invoice in 1040 again and the customer's credit in
 * 2055. Every reader of the one settlement rule (aging, invoice list and detail, customer
 * statement, firm receivables, dashboard, portal, control tie) must say the same: the invoice is
 * open again for what the reversed payment settled, and the 2055 credit is still the customer's.
 *
 * Money is posted only through the real routes and services. Set T1083_TRACE=1 to print the
 * journals at every step. The bill side (2010 and vendor debit notes) is the mirror: a debit note
 * debits A/P in full when raised, so it never settles a bill through the credit and must tie
 * before and after.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";
import { dubaiDaysAgo, dubaiToday } from "../helpers/dates";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const RATE = 3.6725;
const TRACE = process.env.T1083_TRACE === "1";
/** Rounded to fils; `|| 0` folds -0 into 0 so toBe(0) holds. */
const money = (n: number) => Math.round(n * 100) / 100 || 0;

async function glNet(t: Tenant, code: string): Promise<number> {
  const [r] = await h.sql<{ n: string }>(
    `SELECT COALESCE(SUM(ROUND(jl.debit * 100) - ROUND(jl.credit * 100)), 0)::bigint::text AS n
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND a.code = $2`,
    [t.company.id, code]
  );
  return Number(r.n) / 100 || 0;
}

async function trace(t: Tenant, label: string) {
  if (!TRACE) return;
  const rows = await h.sql<{ src: string; kind: string; code: string; d: string; c: string }>(
    `SELECT je.source AS src, je.entry_kind AS kind, a.code, jl.debit::text AS d, jl.credit::text AS c
       FROM journal_entries je JOIN journal_lines jl ON jl.entry_id = je.id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND a.code IN ('1040','2055','2010','1330')
      ORDER BY je.created_at, je.id, a.code`,
    [t.company.id]
  );
  const lines = rows.map((r) => `${r.src}/${r.kind} ${r.code} Dr ${r.d} Cr ${r.c}`);
  console.log(
    `[T1083] ${label}: 1040=${await glNet(t, "1040")} 2055=${-(await glNet(t, "2055"))} 2010=${-(await glNet(t, "2010"))}\n  ${lines.join("\n  ")}`
  );
}

interface Ctx {
  t: Tenant;
  contactId: string;
}

async function setup(foreign = false): Promise<Ctx> {
  const t = await h.createTenant();
  if (foreign) {
    const r = await t.as.post(`${base(t)}/exchange-rates`, {
      fromCurrency: "USD",
      rate: RATE,
      effectiveDate: dubaiDaysAgo(60),
    });
    expect(r.status, r.text).toBeLessThan(300);
  }
  const c = await t.as.post(`${base(t)}/customer-contacts`, { name: "Acme LLC" });
  expect(c.status, c.text).toBeLessThan(300);
  return { t, contactId: c.body.id as string };
}

/** Issue an invoice of unitPrice + 5% VAT (1,050 for 1,000). */
async function issue(c: Ctx, unitPrice = 1000, foreign = false): Promise<string> {
  const r = await c.t.as.post(`${base(c.t)}/invoices`, {
    customerName: "Acme LLC",
    contactId: c.contactId,
    date: dubaiDaysAgo(30),
    dueDate: dubaiDaysAgo(10),
    ...(foreign ? { currency: "USD", exchangeRate: RATE } : {}),
    lines: [{ description: "Consulting", quantity: 1, unitPrice, vatRate: 5 }],
  });
  expect(r.status, r.text).toBe(200);
  const s = await c.t.as.patch(`/api/invoices/${r.body.id}/status`, { status: "sent" });
  expect(s.status, s.text).toBe(200);
  return r.body.id as string;
}

async function pay(c: Ctx, invoiceId: string, amount: number, daysAgo = 20): Promise<string> {
  const bank = await accountByCode(c.t, "1020");
  const p = await c.t.as.post(`${base(c.t)}/invoices/${invoiceId}/payments`, {
    date: dubaiDaysAgo(daysAgo),
    method: "bank",
    paymentAccountId: bank.id,
    amount,
  });
  expect(p.status, p.text).toBe(201);
  return p.body.payment.id as string;
}

/** Full credit note (no lines) or a credit of `price` + 5% VAT. */
async function creditNote(c: Ctx, invoiceId: string, price?: number): Promise<string> {
  const r = await c.t.as.post(`${base(c.t)}/invoices/${invoiceId}/credit-note`, {
    date: dubaiDaysAgo(15),
    ...(price
      ? { lines: [{ description: "Credit", quantity: 1, unitPrice: price, vatRate: 5 }] }
      : {}),
  });
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
}

async function reversePayment(c: Ctx, paymentId: string) {
  const { reverseInvoicePayment } = await import("../../server/services/invoice-payment.service");
  const out = await reverseInvoicePayment({
    companyId: c.t.company.id,
    paymentId,
    actorId: c.t.user.id,
    reason: "Bounced",
  });
  expect(out.reversed).toBe(true);
}

async function creditRow(c: Ctx, sourceType = "credit_note") {
  const credits = await c.t.as.get(`${base(c.t)}/customer-credits`);
  expect(credits.status, credits.text).toBe(200);
  return credits.body.find((x: { sourceType: string }) => x.sourceType === sourceType);
}

interface Seen {
  gl1040: number;
  gl2055: number;
  aging: number;
  agingReconciled: boolean;
  list: number;
  dashboard: number;
  firm: number;
  tie: boolean;
  statement: number;
  invoice: { status: string; open: number; portal: number; list: number };
}

/** What every reader of the settlement rule says about company `c`, with `invoiceId` in detail. */
async function seen(c: Ctx, invoiceId: string, currency = "AED"): Promise<Seen> {
  const { t } = c;
  const aging = await t.as.get(`${base(t)}/reports/aged-receivables`);
  expect(aging.status, aging.text).toBe(200);
  const list = await t.as.get(`${base(t)}/invoices?all=true`);
  const stats = await t.as.get(`${base(t)}/dashboard/stats`);
  const one = (await t.as.get(`/api/invoices/${invoiceId}`)).body;
  const { receivablesByCompany } = await import("../../server/reporting/firm-receivables");
  const firm = (await receivablesByCompany([t.company.id])).get(t.company.id);
  const { controlAccountTies } = await import("../../server/services/control-account-ties.service");
  const ties = await controlAccountTies(t.company.id, dubaiDaysAgo(90), dubaiToday());
  const { buildCustomerStatement } =
    await import("../../server/services/customer-statement.service");
  const st = await buildCustomerStatement({ companyId: t.company.id, contactId: c.contactId });
  const section = st.sections.find((s) => s.currency === currency);
  const { contactInvoices } = await import("../../server/routes/portal.public.routes");
  const portal = (await contactInvoices(t.company.id, c.contactId)).find((r) => r.id === invoiceId);
  const row = list.body.find((i: { id: string }) => i.id === invoiceId);
  return {
    gl1040: await glNet(t, "1040"),
    gl2055: money(-(await glNet(t, "2055"))),
    aging: money(aging.body.totals.total),
    agingReconciled: aging.body.reconciliation.isReconciled === true,
    list: money(
      list.body.reduce(
        (s: number, i: { openBalanceBase: number }) => s + Math.round(i.openBalanceBase * 100),
        0
      ) / 100
    ),
    dashboard: money(stats.body.outstanding),
    firm: money((firm?.openFils ?? 0) / 100),
    tie: ties.find((x) => x.key === "receivables")?.reconciled === true,
    statement: money(section?.aging.total ?? 0),
    invoice: {
      status: one.status,
      open: Number(one.settlement?.amountDue ?? NaN),
      portal: portal?.amountDue ?? NaN,
      list: row?.openBalance ?? NaN,
    },
  };
}

/**
 * Every reader agrees with the ledger: `open` is the AED open receivable (= GL 1040), `credit` the
 * customer credit still in 2055, `docOpen` the invoice's own open balance in its currency.
 */
async function expectAgree(
  c: Ctx,
  invoiceId: string,
  want: { open: number; credit: number; docOpen: number; status?: string; currency?: string }
) {
  const s = await seen(c, invoiceId, want.currency);
  expect(s.gl1040, "GL 1040").toBe(want.open);
  expect(s.gl2055, "GL 2055").toBe(want.credit);
  expect(s.aging, "aged receivables").toBe(want.open);
  expect(s.agingReconciled, "aging reconciliation").toBe(true);
  expect(s.list, "invoice list").toBe(want.open);
  expect(s.dashboard, "dashboard outstanding").toBe(want.open);
  expect(s.firm, "firm receivables").toBe(want.open);
  expect(s.tie, "control account tie").toBe(true);
  expect(s.invoice.open, "invoice detail amountDue").toBe(want.docOpen);
  expect(s.invoice.portal, "portal amountDue").toBe(want.docOpen);
  expect(s.invoice.list, "invoice list openBalance").toBe(want.docOpen);
  if (want.status) expect(s.invoice.status, "invoice status").toBe(want.status);
  // The statement lists the document-currency open items (it includes every invoice of the contact).
  expect(s.statement, "customer statement").toBe(want.docOpen);
}

describe("T-1083 receivables: a credit that went to 2055, then the payment is reversed", () => {
  it("paid, fully credited: nothing owed and 1,050 of customer credit (control, unchanged)", async () => {
    const c = await setup();
    const inv = await issue(c);
    await pay(c, inv, 1050);
    await creditNote(c, inv);
    await trace(c.t, "paid, full credit note");
    await expectAgree(c, inv, { open: 0, credit: 1050, docOpen: 0, status: "paid" });
  });

  it("paid, fully credited, payment reversed: open again in 1040, the 2055 credit stays", async () => {
    const c = await setup();
    const inv = await issue(c);
    const payment = await pay(c, inv, 1050);
    await creditNote(c, inv);
    await reversePayment(c, payment);
    await trace(c.t, "paid, full credit note, payment reversed");
    await expectAgree(c, inv, { open: 1050, credit: 1050, docOpen: 1050, status: "sent" });
  });

  it("paid, partly credited (105), payment reversed: 1,050 open, 105 credit", async () => {
    const c = await setup();
    const inv = await issue(c);
    const payment = await pay(c, inv, 1050);
    await creditNote(c, inv, 100);
    await expectAgree(c, inv, { open: 0, credit: 105, docOpen: 0, status: "paid" });
    await reversePayment(c, payment);
    await trace(c.t, "paid, 105 credit note, payment reversed");
    await expectAgree(c, inv, { open: 1050, credit: 105, docOpen: 1050 });
  });

  it("part-paid 400, fully credited (650 to 1040, 400 to 2055), payment reversed: 400 open", async () => {
    const c = await setup();
    const inv = await issue(c);
    const payment = await pay(c, inv, 400);
    await creditNote(c, inv);
    await expectAgree(c, inv, { open: 0, credit: 400, docOpen: 0, status: "paid" });
    await reversePayment(c, payment);
    await trace(c.t, "part-paid 400, full credit note, payment reversed");
    await expectAgree(c, inv, { open: 400, credit: 400, docOpen: 400, status: "partial" });
  });

  it("two payments, fully credited, the second reversed: that payment is open again", async () => {
    const c = await setup();
    const inv = await issue(c);
    await pay(c, inv, 500, 25);
    const second = await pay(c, inv, 550, 20);
    await creditNote(c, inv);
    await reversePayment(c, second);
    await trace(c.t, "two payments, full credit note, second reversed");
    await expectAgree(c, inv, { open: 550, credit: 1050, docOpen: 550 });
  });

  it("credit note before the payment (105 to 1040), then paid and reversed: no change from the old rule", async () => {
    const c = await setup();
    const inv = await issue(c);
    await creditNote(c, inv, 100);
    const payment = await pay(c, inv, 945);
    await expectAgree(c, inv, { open: 0, credit: 0, docOpen: 0, status: "paid" });
    await reversePayment(c, payment);
    await expectAgree(c, inv, { open: 945, credit: 0, docOpen: 945 });
  });

  it("USD invoice, paid, fully credited, payment reversed: USD 105 open, USD 105 credit", async () => {
    const c = await setup(true);
    const inv = await issue(c, 100, true);
    const payment = await pay(c, inv, 105);
    await creditNote(c, inv);
    await expectAgree(c, inv, {
      open: 0,
      credit: 385.61,
      docOpen: 0,
      status: "paid",
      currency: "USD",
    });
    await reversePayment(c, payment);
    await trace(c.t, "USD paid, full credit note, payment reversed");
    await expectAgree(c, inv, {
      open: 385.61,
      credit: 385.61,
      docOpen: 105,
      currency: "USD",
    });
  });

  it("credit applied to another invoice, then the payment reversed: this invoice is open, the other stays settled", async () => {
    const c = await setup();
    const inv = await issue(c);
    const other = await issue(c);
    const payment = await pay(c, inv, 1050);
    await creditNote(c, inv);
    const credit = await creditRow(c);
    const apply = await c.t.as.post(`${base(c.t)}/customer-credits/${credit.id}/apply`, {
      invoiceId: other,
      amount: 1050,
    });
    expect(apply.status, apply.text).toBe(201);
    await expectAgree(c, inv, { open: 0, credit: 0, docOpen: 0, status: "paid" });
    await reversePayment(c, payment);
    await trace(c.t, "credit applied to another invoice, payment reversed");
    await expectAgree(c, inv, { open: 1050, credit: 0, docOpen: 1050 });
    expect((await c.t.as.get(`/api/invoices/${other}`)).body.settlement.amountDue).toBe("0.00");
  });

  it("credit refunded in cash, then the payment reversed: open again, no credit left", async () => {
    const c = await setup();
    const inv = await issue(c);
    const payment = await pay(c, inv, 1050);
    await creditNote(c, inv);
    const credit = await creditRow(c);
    const bank = await accountByCode(c.t, "1020");
    const refund = await c.t.as.post(`${base(c.t)}/customer-credits/${credit.id}/refund`, {
      amount: 1050,
      date: dubaiDaysAgo(12),
      paymentAccountId: bank.id,
    });
    expect(refund.status, refund.text).toBe(201);
    await reversePayment(c, payment);
    await trace(c.t, "credit refunded, payment reversed");
    await expectAgree(c, inv, { open: 1050, credit: 0, docOpen: 1050 });
  });

  it("reversed credit used on the same invoice afterwards: the open balance falls again", async () => {
    const c = await setup();
    const inv = await issue(c);
    const payment = await pay(c, inv, 1050);
    await creditNote(c, inv);
    await reversePayment(c, payment);
    const credit = await creditRow(c);
    const apply = await c.t.as.post(`${base(c.t)}/customer-credits/${credit.id}/apply`, {
      invoiceId: inv,
      amount: 1050,
    });
    expect(apply.status, apply.text).toBe(201);
    await trace(c.t, "payment reversed, then credit applied to the same invoice");
    await expectAgree(c, inv, { open: 0, credit: 0, docOpen: 0, status: "paid" });
  });

  it("credit note voided after the payment reversal: 1,050 open, no credit (control, unchanged)", async () => {
    const c = await setup();
    const inv = await issue(c);
    const payment = await pay(c, inv, 1050);
    const cn = await creditNote(c, inv);
    await reversePayment(c, payment);
    const v = await c.t.as.post(`/api/credit-notes/${cn}/void`, {});
    expect(v.status, v.text).toBe(200);
    await trace(c.t, "payment reversed, then credit note voided");
    await expectAgree(c, inv, { open: 1050, credit: 0, docOpen: 1050 });
  });

  it("payment taken and reversed the same day (a void, no reversal row): same answer", async () => {
    const c = await setup();
    const inv = await issue(c);
    const payment = await pay(c, inv, 1050, 0);
    await creditNote(c, inv);
    await reversePayment(c, payment);
    await trace(c.t, "same-day payment void after the credit note");
    await expectAgree(c, inv, { open: 1050, credit: 1050, docOpen: 1050 });
  });
});

describe("T-1083 payables: the mirror (2010 and a vendor debit note) already ties", () => {
  async function bill(c: Ctx, number: string, daysAgo = 25) {
    const b = await c.t.as.post(`${base(c.t)}/bills`, {
      vendor_name: "Acme Hosting LLC",
      vendor_trn: "100000000000003",
      bill_number: number,
      bill_date: dubaiDaysAgo(daysAgo),
      due_date: dubaiDaysAgo(5),
      line_items: [{ description: "Hosting", quantity: 1, unit_price: 1000, vat_rate: 5 }],
    });
    expect(b.status, b.text).toBe(200);
    const a = await c.t.as.post(`/api/bills/${b.body.id}/approve`, {});
    expect(a.status, a.text).toBe(200);
    return b.body.id as string;
  }

  async function payBill(c: Ctx, billId: string, amount: number): Promise<string> {
    const p = await c.t.as.post(`/api/bills/${billId}/payments`, {
      payment_date: dubaiDaysAgo(20),
      amount,
    });
    expect(p.status, p.text).toBeLessThan(300);
    const [row] = await h.sql<{ id: string }>(
      `SELECT id FROM bill_payments WHERE bill_id = $1 AND kind = 'payment' ORDER BY created_at DESC LIMIT 1`,
      [billId]
    );
    return row.id;
  }

  async function debitNote(c: Ctx, billId: string, amount: number): Promise<string> {
    const r = await c.t.as.post(`${base(c.t)}/debit-notes`, {
      bill_id: billId,
      note_date: dubaiDaysAgo(15),
      reason: "Credit",
      lines: [{ description: "Credit", amount, vat_rate: 5 }],
    });
    expect(r.status, r.text).toBe(201);
    return r.body.id as string;
  }

  async function expectPayables(c: Ctx, billId: string, open: number, unapplied: number) {
    const gl2010 = money(-(await glNet(c.t, "2010")));
    expect(gl2010, "GL 2010").toBe(money(open - unapplied));
    const aging = await c.t.as.get(`${base(c.t)}/reports/aged-payables`);
    expect(aging.status, aging.text).toBe(200);
    expect(money(aging.body.totals.total), "aged payables").toBe(open);
    expect(money(aging.body.unappliedCredits), "unapplied debit notes").toBe(unapplied);
    expect(money(aging.body.netTotal), "net").toBe(gl2010);
    expect(aging.body.reconciliation.isReconciled).toBe(true);
    const list = await c.t.as.get(`${base(c.t)}/bills`);
    const row = list.body.find((x: { id: string }) => x.id === billId);
    expect(Number(row.open_balance), "bill open balance").toBe(open);
    const stats = await c.t.as.get(`${base(c.t)}/dashboard/stats`);
    expect(money(stats.body.outstandingPayables), "dashboard payables").toBe(gl2010);
    const { controlAccountTies } =
      await import("../../server/services/control-account-ties.service");
    const ties = await controlAccountTies(c.t.company.id, dubaiDaysAgo(90), dubaiToday());
    expect(ties.find((x) => x.key === "payables")?.reconciled).toBe(true);
  }

  it("bill paid, debit note, payment voided: the bill is open again, the note is an unapplied credit", async () => {
    const c = await setup();
    const b = await bill(c, "B-1");
    const payment = await payBill(c, b, 1050);
    await debitNote(c, b, 1000);
    await trace(c.t, "bill paid, full debit note");
    await expectPayables(c, b, 0, 1050);
    const v = await c.t.as.post(`/api/bills/${b}/payments/${payment}/void`, { reason: "Wrong" });
    expect(v.status, v.text).toBe(200);
    await trace(c.t, "bill paid, full debit note, payment voided");
    await expectPayables(c, b, 1050, 1050);
  });

  it("debit note applied to another bill, then the first payment voided", async () => {
    const c = await setup();
    const b1 = await bill(c, "B-1");
    const b2 = await bill(c, "B-2");
    const payment = await payBill(c, b1, 1050);
    const dn = await debitNote(c, b1, 1000);
    const ap = await c.t.as.post(`${base(c.t)}/debit-notes/${dn}/apply`, {
      bill_id: b2,
      amount: 1050,
      date: dubaiDaysAgo(10),
    });
    expect(ap.status, ap.text).toBe(200);
    const v = await c.t.as.post(`/api/bills/${b1}/payments/${payment}/void`, { reason: "Wrong" });
    expect(v.status, v.text).toBe(200);
    await trace(c.t, "debit note applied elsewhere, first payment voided");
    await expectPayables(c, b1, 1050, 0);
  });

  it("part-paid bill, partial debit note, payment voided", async () => {
    const c = await setup();
    const b = await bill(c, "B-1");
    const payment = await payBill(c, b, 400);
    await debitNote(c, b, 100);
    const v = await c.t.as.post(`/api/bills/${b}/payments/${payment}/void`, { reason: "Wrong" });
    expect(v.status, v.text).toBe(200);
    await expectPayables(c, b, 1050, 105);
  });
});

describe("T-1083 before/after: only the reversed-payment case moves", () => {
  /** The credited component as it was before T-1083 (every credit-note invoice counts in full). */
  const OLD_CREDITED = `COALESCE((SELECT SUM(-scn.total) FROM invoices scn
      WHERE scn.original_invoice_id = i.id AND scn.company_id = i.company_id
        AND scn.invoice_type = 'credit_note' AND scn.status NOT IN ('draft', 'void', 'cancelled')), 0)`;

  it("open balances of a mixed set equal the old rule except the invoice whose payment was reversed", async () => {
    const c = await setup();
    const unpaid = await issue(c);
    const part = await issue(c);
    await pay(c, part, 400);
    const cnBefore = await issue(c);
    await creditNote(c, cnBefore, 100);
    await pay(c, cnBefore, 945);
    const paidThenCredit = await issue(c);
    await pay(c, paidThenCredit, 1050);
    await creditNote(c, paidThenCredit);
    const partCredit = await issue(c);
    await pay(c, partCredit, 400);
    await creditNote(c, partCredit);
    const overpaid = await issue(c);
    await pay(c, overpaid, 1050);
    await creditNote(c, overpaid, 100);
    const settledByCredit = await issue(c);
    await creditNote(c, settledByCredit);
    const reversed = await issue(c);
    const payment = await pay(c, reversed, 1050);
    await creditNote(c, reversed);
    await reversePayment(c, payment);

    const { receivableSettlementPartsSql, receivableOpenSql } =
      await import("../../server/reporting/settlement");
    const p = receivableSettlementPartsSql("i");
    const oldOpen = `GREATEST(i.total - (${p.paid} + ${OLD_CREDITED} + ${p.applied}), 0)`;
    const rows = await h.sql<{ id: string; old_open: string; new_open: string }>(
      `SELECT i.id, ${oldOpen}::text AS old_open, ${receivableOpenSql("i")}::text AS new_open
         FROM invoices i WHERE i.company_id = $1 AND i.invoice_type = 'invoice'`,
      [c.t.company.id]
    );
    const moved = rows.filter((r) => Number(r.old_open) !== Number(r.new_open));
    expect(rows.length).toBe(8);
    expect(moved.map((r) => [r.id, Number(r.old_open), Number(r.new_open)])).toEqual([
      [reversed, 0, 1050],
    ]);
    // The unreversed neighbours keep their figures.
    const by = (id: string) => Number(rows.find((r) => r.id === id)!.new_open);
    expect(
      [unpaid, part, cnBefore, paidThenCredit, partCredit, overpaid, settledByCredit].map(by)
    ).toEqual([1050, 650, 0, 0, 0, 0, 0]);
  });
});
