/**
 * T-140: review follow-ups to T-124 (voiding an invoice payment whose journal is already reversed).
 *  - the "existing reversal" must really reverse this payment's journal (kind and link), not just
 *    be some posted, un-reversed entry;
 *  - bad-debt relief recovery undone by the void lands on the day of the existing GL reversal, with
 *    or without an explicit date (the settlement reversal row already does), so both stay in one
 *    VAT period.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();

const WRITTEN_OFF = "2026-08-18";
const CLAIMED = "2026-08-20";
const PAID = "2026-09-01";
const GL_REVERSED = "2026-09-20";
const EXPLICIT = "2026-10-10";

async function paidInvoice(t: Tenant, paymentDate: string, amount = 1050) {
  const bank = await accountByCode(t, "1020");
  const c = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
    customerName: "Void Customer LLC",
    date: "2026-01-10",
    dueDate: "2026-02-10",
    lines: [{ description: "Consulting", quantity: 1, unitPrice: 1000, vatRate: 5 }],
  });
  expect(c.status, c.text).toBe(200);
  const s = await t.as.patch(`/api/invoices/${c.body.id}/status`, { status: "sent" });
  expect(s.status, s.text).toBe(200);
  const p = await t.as.post(`/api/companies/${t.company.id}/invoices/${c.body.id}/payments`, {
    date: paymentDate,
    method: "bank",
    paymentAccountId: bank.id,
    amount,
  });
  expect(p.status, p.text).toBe(201);
  return { invoiceId: c.body.id as string, paymentId: p.body.payment.id as string };
}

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
  h.sql<{ id: string; method: string; d: string }>(
    `SELECT id, method, to_char(date, 'YYYY-MM-DD') AS d
       FROM invoice_payments WHERE invoice_id = $1 ORDER BY created_at, id`,
    [invoiceId]
  );

describe("T-140 existing-reversal identity check", () => {
  it("refuses when reversed_by_entry_id points at an unrelated posted entry", async () => {
    const t = await h.createTenant();
    const a = await paidInvoice(t, PAID);
    const b = await paidInvoice(t, PAID);
    const [other] = await h.sql<{ journal_entry_id: string }>(
      `SELECT journal_entry_id FROM invoice_payments WHERE id = $1`,
      [b.paymentId]
    );
    const [mine] = await h.sql<{ journal_entry_id: string }>(
      `SELECT journal_entry_id FROM invoice_payments WHERE id = $1`,
      [a.paymentId]
    );
    // Corrupted link: the "reversal" is another payment's ordinary, posted, un-reversed journal.
    await h.sql(`UPDATE journal_entries SET reversed_by_entry_id = $2 WHERE id = $1`, [
      mine.journal_entry_id,
      other.journal_entry_id,
    ]);
    await expect(voidPayment(t, a.paymentId)).rejects.toMatchObject({
      code: "PAYMENT_REVERSAL_REVIEW_REQUIRED",
    });
    expect(await paymentRows(a.invoiceId)).toHaveLength(1);
  });

  it("refuses when the linked reversal entry reverses a different entry", async () => {
    const t = await h.createTenant();
    const a = await paidInvoice(t, PAID);
    const b = await paidInvoice(t, PAID);
    const { reversal: otherReversal } = await reverseElsewhere(t, b.paymentId, GL_REVERSED);
    const [mine] = await h.sql<{ journal_entry_id: string }>(
      `SELECT journal_entry_id FROM invoice_payments WHERE id = $1`,
      [a.paymentId]
    );
    // A genuine reversal entry, but of payment B's journal, not this payment's.
    await h.sql(`UPDATE journal_entries SET reversed_by_entry_id = $2 WHERE id = $1`, [
      mine.journal_entry_id,
      otherReversal,
    ]);
    await expect(voidPayment(t, a.paymentId)).rejects.toMatchObject({
      code: "PAYMENT_REVERSAL_REVIEW_REQUIRED",
    });
    expect(await paymentRows(a.invoiceId)).toHaveLength(1);
  });
});

describe("T-140 relief recovery date when the journal was already reversed", () => {
  async function reliefSetup() {
    const t = await h.createTenant({ name: "T140Relief", planId: "professional" });
    const c = await t.as.post(`/api/companies/${t.company.id}/customer-contacts`, {
      name: "Acme LLC",
      email: "ap@acme.example",
    });
    expect(c.status, c.text).toBeLessThan(300);
    const i = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
      contactId: c.body.id,
      placeOfSupplyEmirate: "dubai",
      date: "2026-01-10",
      lines: [{ description: "Work", quantity: 1, unitPrice: 1000, vatRate: 5 }],
    });
    expect(i.status, i.text).toBe(200);
    expect((await t.as.patch(`/api/invoices/${i.body.id}/status`, { status: "sent" })).status).toBe(
      200
    );
    const w = await t.as.post(`/api/companies/${t.company.id}/invoices/${i.body.id}/write-off`, {
      date: WRITTEN_OFF,
      reason: "Insolvency",
    });
    expect(w.status, w.text).toBe(201);
    const claim = await t.as.post(`/api/companies/${t.company.id}/vat/bad-debt-relief`, {
      invoiceId: i.body.id,
      claimDate: CLAIMED,
      writtenOff: true,
      customerNotified: true,
      customerNotifiedAt: "2026-08-19",
    });
    expect(claim.status, claim.text).toBe(201);
    const bank = await accountByCode(t, "1020");
    const pay = await t.as.post(`/api/companies/${t.company.id}/invoices/${i.body.id}/payments`, {
      amount: 300,
      date: PAID,
      paymentAccountId: bank.id,
    });
    expect(pay.status, pay.text).toBe(201);
    return { t, invoiceId: i.body.id as string, paymentId: pay.body.payment.id as string };
  }

  const recoveryReversalDates = (t: Tenant) =>
    h.sql<{ d: string }>(
      `SELECT to_char(je.date, 'YYYY-MM-DD') AS d
         FROM journal_entries je
        WHERE je.company_id = $1 AND je.source = 'vat_bad_debt_relief' AND je.entry_kind = 'reversal'
        ORDER BY je.date`,
      [t.company.id]
    );

  it("an explicit date does not move the recovery away from the existing GL reversal", async () => {
    const { t, invoiceId, paymentId } = await reliefSetup();
    await reverseElsewhere(t, paymentId, GL_REVERSED);
    expect((await voidPayment(t, paymentId, EXPLICIT)).reversed).toBe(true);
    const rows = await paymentRows(invoiceId);
    expect(rows.find((r) => r.method === "payment_reversal")!.d).toBe(GL_REVERSED);
    const dates = await recoveryReversalDates(t);
    expect(dates.length).toBeGreaterThan(0);
    // Same day (hence same VAT period) as the settlement reversal row, not the explicit date.
    expect(dates.map((r) => r.d)).toEqual(dates.map(() => GL_REVERSED));
  }, 300_000);

  it("with no date the recovery is undone on the day of the existing GL reversal", async () => {
    const { t, invoiceId, paymentId } = await reliefSetup();
    await reverseElsewhere(t, paymentId, GL_REVERSED);
    expect((await voidPayment(t, paymentId)).reversed).toBe(true);
    const rows = await paymentRows(invoiceId);
    expect(rows.find((r) => r.method === "payment_reversal")!.d).toBe(GL_REVERSED);
    const dates = await recoveryReversalDates(t);
    expect(dates.length).toBeGreaterThan(0);
    expect(dates.map((r) => r.d)).toEqual(dates.map(() => GL_REVERSED));
  }, 300_000);
});
