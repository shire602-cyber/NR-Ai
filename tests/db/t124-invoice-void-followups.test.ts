/**
 * T-124: follow-ups to T-122 (kept voided invoice payments + negative 'payment_reversal' rows).
 *  - d: a payment whose journal was already reversed elsewhere is no longer deleted on void: the
 *       row is kept and a reversal row dated like the existing GL reversal keeps as-of aging tied
 *       to GL 1040.
 *  - e: the same-day check uses the journal day (not invoice_payments.date); a payment with no
 *       journal has nothing in the GL, so its row is simply deleted.
 *  - b: the e-invoice cash-sale payment means ignores a voided receipt.
 *  - c: read APIs mark the kept original (`voided`) and the reversal row (`reversesPaymentId`).
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";
import { dubaiIso, dubaiToday } from "../helpers/dates";

const h = useHarness();
const daysAgo = (n: number) => dubaiIso(new Date(Date.now() - n * 86_400_000));
const today = () => dubaiIso(new Date());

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
  return reverseInvoicePayment({
    companyId: t.company.id,
    paymentId,
    actorId: t.user.id,
    reason: "Wrong bank account",
    ...(date ? { date } : {}),
  });
}

const paymentRows = (invoiceId: string) =>
  h.sql<{ id: string; method: string; amount: string; d: string; reference: string | null }>(
    `SELECT id, method, amount::text, to_char(date, 'YYYY-MM-DD') AS d, reference
       FROM invoice_payments WHERE invoice_id = $1 ORDER BY created_at, id`,
    [invoiceId]
  );

describe("T-124 invoice payment void follow-ups", () => {
  it("d: a payment whose journal was already reversed keeps its row and gets a reversal row dated like that entry", async () => {
    const t = await h.createTenant();
    const { invoiceId, paymentId } = await paidInvoice(t);
    const [pay] = await h.sql<{ journal_entry_id: string }>(
      `SELECT journal_entry_id FROM invoice_payments WHERE id = $1`,
      [paymentId]
    );
    // The GL reversal happens elsewhere (e.g. a bank unmatch), dated today.
    const { reverseEntry } = await import("../../server/ledger");
    const kernel = await reverseEntry(
      pay.journal_entry_id,
      { date: today(), reason: "Reversed elsewhere" },
      { actorId: t.user.id, companyId: t.company.id }
    );
    const out = await voidPayment(t, paymentId);
    expect(out.reversed).toBe(true);

    const rows = await paymentRows(invoiceId);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.id === paymentId)).toBeTruthy();
    const rev = rows.find((r) => r.method === "payment_reversal")!;
    expect(rev).toMatchObject({ amount: "-1050.00", d: today(), reference: paymentId });
    const [link] = await h.sql<{ journal_entry_id: string }>(
      `SELECT journal_entry_id FROM invoice_payments WHERE id = $1`,
      [rev.id]
    );
    expect(link.journal_entry_id).toBe(kernel.reversal.id);

    // Between the payment and the GL reversal the invoice is settled in both views.
    for (const asOf of [daysAgo(20), today()]) {
      expect(await agingTotal(t, asOf), asOf).toBeCloseTo(await gl1040(t, asOf), 2);
    }
    expect(await gl1040(t, daysAgo(20))).toBe(0);
    // A second void is a no-op.
    expect((await voidPayment(t, paymentId)).reversed).toBe(false);
    expect(await paymentRows(invoiceId)).toHaveLength(2);
  });

  // The two (e) tests below pin behaviour T-122 already shipped; they pass on the base too.
  it("e (pin of T-122): the same-day check uses the journal day, not invoice_payments.date", async () => {
    const t = await h.createTenant();
    const { invoiceId, paymentId } = await paidInvoice(t);
    // A legacy/imported row whose own date differs from its journal's (journal is 40 days ago).
    await h.sql(`UPDATE invoice_payments SET date = $2::timestamp WHERE id = $1`, [
      paymentId,
      new Date(`${daysAgo(10)}T08:00:00.000Z`).toISOString(),
    ]);
    // Void dated like the row (10 days ago): same day as the row, not as the journal.
    const out = await voidPayment(t, paymentId, daysAgo(10));
    expect(out.reversed).toBe(true);
    const rows = await paymentRows(invoiceId);
    expect(rows.map((r) => r.method).sort()).toEqual(["bank", "payment_reversal"]);
    expect(rows.find((r) => r.method === "payment_reversal")!.d).toBe(daysAgo(10));
  });

  it("e (pin of T-122): a payment with no journal link is voided by deleting its row (nothing in the GL)", async () => {
    const t = await h.createTenant();
    const { invoiceId, paymentId } = await paidInvoice(t);
    await h.sql(`UPDATE invoice_payments SET journal_entry_id = NULL WHERE id = $1`, [paymentId]);
    const glBefore = await gl1040(t, today());
    const out = await voidPayment(t, paymentId);
    expect(out.reversed).toBe(true);
    expect(await paymentRows(invoiceId)).toHaveLength(0);
    expect(await gl1040(t, today())).toBe(glBefore);
    const [inv] = await h.sql<{ status: string }>(`SELECT status FROM invoices WHERE id = $1`, [
      invoiceId,
    ]);
    expect(inv.status).not.toBe("paid");
  });

  it("b: a voided cash-sale receipt is not used as the e-invoice payment means", async () => {
    const t = await h.createTenant();
    const base = `/api/companies/${t.company.id}`;
    const bank = await t.as.post(`${base}/bank-accounts`, { nameEn: "Cash", bankName: "Bank" });
    expect(bank.status, bank.text).toBe(201);
    const sale = await t.as.post(`${base}/cash-sales`, {
      customerName: "Walk-in customer",
      buyerType: "consumer",
      date: dubaiToday(),
      placeOfSupplyEmirate: "dubai",
      paymentAccountId: bank.body.glAccountId,
      method: "cash",
      lines: [{ description: "Counter service", quantity: 1, unitPrice: 100, vatRate: 0.05 }],
    });
    expect(sale.status, sale.text).toBe(201);
    const invoiceId = sale.body.id as string;
    const [orig] = await h.sql<{ id: string; amount: string; company_id: string }>(
      `SELECT id, amount::text, company_id FROM invoice_payments WHERE invoice_id = $1`,
      [invoiceId]
    );
    // The cash receipt was voided (kept + reversal row), then the sale was paid again by card on
    // the same date: the card receipt is the live payment means.
    await h.sql(
      `INSERT INTO invoice_payments (invoice_id, company_id, amount, date, method, reference, created_by)
       VALUES ($1, $2, -($3::numeric), now(), 'payment_reversal', $4, $5)`,
      [invoiceId, orig.company_id, orig.amount, orig.id, t.user.id]
    );
    await h.sql(
      `INSERT INTO invoice_payments (invoice_id, company_id, amount, date, method, created_at, created_by)
       SELECT invoice_id, company_id, amount, date, 'card', now() + interval '1 minute', created_by
         FROM invoice_payments WHERE id = $1`,
      [orig.id]
    );
    const { loadEInvoiceContext } = await import("../../server/services/einvoice/context");
    const { storage } = await import("../../server/storage");
    const company = (await storage.getCompany(t.company.id))!;
    const invoice = (await storage.getInvoice(invoiceId, company.id))!;
    const ctx = await loadEInvoiceContext(invoice, company);
    expect(ctx.options?.paymentMeansCode).toBe("48");
  });

  it("c: read APIs mark the kept original and the reversal row", async () => {
    const t = await h.createTenant();
    const { invoiceId, paymentId } = await paidInvoice(t);
    await voidPayment(t, paymentId, daysAgo(10));
    const r = await t.as.get(`/api/companies/${t.company.id}/invoices/${invoiceId}/payments`);
    expect(r.status, r.text).toBe(200);
    const rows = r.body as Array<Record<string, unknown>>;
    const original = rows.find((p) => p.id === paymentId)!;
    const reversal = rows.find((p) => p.method === "payment_reversal")!;
    expect(original.voided).toBe(true);
    expect(original.reversesPaymentId).toBeUndefined();
    expect(reversal.reversesPaymentId).toBe(paymentId);
    expect(reversal.voided).toBeUndefined();

    const k = await t.as.post(`/api/companies/${t.company.id}/api-keys`, {
      name: "T124",
      scopes: ["read:payments"],
    });
    expect(k.status, k.text).toBe(201);
    // limit 1: the reversal row (newest) is on page one, the original on page two.
    const auth = { token: null, headers: { Authorization: `ApiKey ${k.body.key}` } };
    const page2 = await h.anon.get(`/api/v1/payments?limit=1&offset=1`, auth);
    expect(page2.status, page2.text).toBe(200);
    expect(page2.body.data[0]).toMatchObject({ id: paymentId, voided: true });
    const page1 = await h.anon.get(`/api/v1/payments?limit=1&offset=0`, auth);
    expect(page1.body.data[0]).toMatchObject({
      method: "payment_reversal",
      reversesPaymentId: paymentId,
    });
  });

  it("c: another company's reversal row with the same reference never marks this payment", async () => {
    const t = await h.createTenant();
    const other = await h.createSecondTenant();
    const { paymentId } = await paidInvoice(t);
    const { invoiceId: otherInvoice } = await paidInvoice(other);
    await h.sql(
      `INSERT INTO invoice_payments (invoice_id, company_id, amount, date, method, reference, created_by)
       VALUES ($1, $2, -1050, now(), 'payment_reversal', $3, $4)`,
      [otherInvoice, other.company.id, paymentId, other.user.id]
    );
    const k = await t.as.post(`/api/companies/${t.company.id}/api-keys`, {
      name: "T124x",
      scopes: ["read:payments"],
    });
    expect(k.status, k.text).toBe(201);
    const r = await h.anon.get(`/api/v1/payments`, {
      token: null,
      headers: { Authorization: `ApiKey ${k.body.key}` },
    });
    expect(r.status, r.text).toBe(200);
    const row = (r.body.data as Array<Record<string, unknown>>).find((p) => p.id === paymentId)!;
    expect(row.voided).toBeUndefined();
  });

  async function reverseElsewhere(t: Tenant, paymentId: string, date: string) {
    const [pay] = await h.sql<{ journal_entry_id: string }>(
      `SELECT journal_entry_id FROM invoice_payments WHERE id = $1`,
      [paymentId]
    );
    const { reverseEntry } = await import("../../server/ledger");
    const kernel = await reverseEntry(
      pay.journal_entry_id,
      { date, reason: "Reversed elsewhere" },
      { actorId: t.user.id, companyId: t.company.id }
    );
    return { original: pay.journal_entry_id, reversal: kernel.reversal.id };
  }

  it("d: already reversed on the payment's own day deletes the row (same day nets to zero)", async () => {
    const t = await h.createTenant();
    const { invoiceId, paymentId } = await paidInvoice(t);
    await reverseElsewhere(t, paymentId, daysAgo(40));
    expect((await voidPayment(t, paymentId)).reversed).toBe(true);
    expect(await paymentRows(invoiceId)).toHaveLength(0);
  });

  // Pin, not a T-124 test: the bank-claim check (an expectedAllocation with no matching bank match)
  // refuses this before the already-reversed path is reached, so it passes without T-124.
  it("d (pin of the bank-claim check): already reversed with an expectedAllocation is refused for review", async () => {
    const t = await h.createTenant();
    const { invoiceId, paymentId } = await paidInvoice(t);
    const { original } = await reverseElsewhere(t, paymentId, today());
    const { reverseInvoicePayment } = await import("../../server/services/invoice-payment.service");
    await expect(
      reverseInvoicePayment({
        companyId: t.company.id,
        paymentId,
        actorId: t.user.id,
        reason: "Unmatch",
        expectedAllocation: {
          matchId: "00000000-0000-0000-0000-000000000001",
          bankTransactionId: "00000000-0000-0000-0000-000000000002",
          invoiceId,
          journalEntryId: original,
        },
      })
    ).rejects.toMatchObject({ code: "PAYMENT_REVERSAL_REVIEW_REQUIRED" });
    expect(await paymentRows(invoiceId)).toHaveLength(1);
  });

  it("d: an existing reversal entry that was itself reversed is refused for review", async () => {
    const t = await h.createTenant();
    const { invoiceId, paymentId } = await paidInvoice(t);
    const { original, reversal } = await reverseElsewhere(t, paymentId, today());
    await h.sql(`UPDATE journal_entries SET reversed_by_entry_id = $2 WHERE id = $1`, [
      reversal,
      original,
    ]);
    await expect(voidPayment(t, paymentId)).rejects.toMatchObject({
      code: "PAYMENT_REVERSAL_REVIEW_REQUIRED",
    });
    expect(await paymentRows(invoiceId)).toHaveLength(1);
  });
});
