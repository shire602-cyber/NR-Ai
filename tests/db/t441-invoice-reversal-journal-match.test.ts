/**
 * T-441: the invoice payment reversal guard must also refuse a bank match recorded with
 * target_type='journal' (target_id = journal_entry_id = the payment's journal, payment_id NULL),
 * not only matches that name the payment or the invoice.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();

async function paidInvoice(t: Tenant, paymentAccountId?: string) {
  const bank = paymentAccountId ? { id: paymentAccountId } : await accountByCode(t, "1020");
  const c = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
    customerName: "Guard Customer LLC",
    date: "2026-01-10",
    dueDate: "2026-02-10",
    lines: [{ description: "Consulting", quantity: 1, unitPrice: 1000, vatRate: 5 }],
  });
  expect(c.status, c.text).toBe(200);
  const s = await t.as.patch(`/api/invoices/${c.body.id}/status`, { status: "sent" });
  expect(s.status, s.text).toBe(200);
  const p = await t.as.post(`/api/companies/${t.company.id}/invoices/${c.body.id}/payments`, {
    date: "2026-09-01",
    method: "bank",
    paymentAccountId: bank.id,
    amount: 1050,
  });
  expect(p.status, p.text).toBe(201);
  const paymentId = p.body.payment.id as string;
  const [row] = await h.sql<{ journal_entry_id: string }>(
    `SELECT journal_entry_id FROM invoice_payments WHERE id = $1`,
    [paymentId]
  );
  return { invoiceId: c.body.id as string, paymentId, journalId: row.journal_entry_id };
}

async function addMatch(
  t: Tenant,
  m: {
    targetType: string;
    targetId: string | null;
    journalId: string | null;
    paymentId: string | null;
  }
) {
  const [bt] = await h.sql<{ id: string }>(
    `INSERT INTO bank_transactions (company_id, transaction_date, description, amount)
     VALUES ($1, '2026-09-01', 'Deposit', 1050) RETURNING id`,
    [t.company.id]
  );
  const [row] = await h.sql<{ id: string }>(
    `INSERT INTO bank_transaction_matches
       (company_id, bank_transaction_id, match_group_id, target_type, target_id, amount,
        journal_entry_id, payment_id, status)
     VALUES ($1, $2, gen_random_uuid(), $3, $4, 1050, $5, $6, 'active') RETURNING id`,
    [t.company.id, bt.id, m.targetType, m.targetId, m.journalId, m.paymentId]
  );
  return row.id;
}

async function voidPayment(t: Tenant, paymentId: string) {
  const { reverseInvoicePayment } = await import("../../server/services/invoice-payment.service");
  return reverseInvoicePayment({
    companyId: t.company.id,
    paymentId,
    actorId: t.user.id,
    reason: "Wrong bank account",
  });
}

async function state(journalId: string) {
  const pays = await h.sql(`SELECT id, method FROM invoice_payments ORDER BY created_at, id`);
  const [je] = await h.sql<{ reversed_by_entry_id: string | null; status: string }>(
    `SELECT reversed_by_entry_id, status FROM journal_entries WHERE id = $1`,
    [journalId]
  );
  return { pays, je };
}

describe("T-441 reversal guard and journal-target bank matches", () => {
  it("refuses with a journal-target match, then succeeds once the match is reversed", async () => {
    const t = await h.createTenant();
    const a = await paidInvoice(t);
    const before = await state(a.journalId);
    const matchId = await addMatch(t, {
      targetType: "journal",
      targetId: a.journalId,
      journalId: a.journalId,
      paymentId: null,
    });
    await expect(voidPayment(t, a.paymentId)).rejects.toMatchObject({
      code: "PAYMENT_REVERSAL_REVIEW_REQUIRED",
      statusCode: 409,
    });
    expect(await state(a.journalId)).toEqual(before);

    await h.sql(`UPDATE bank_transaction_matches SET status = 'reversed' WHERE id = $1`, [matchId]);
    await voidPayment(t, a.paymentId);
    const after = await state(a.journalId);
    expect(after.je.reversed_by_entry_id).toBeTruthy();
  });

  it("still refuses a pending journal-target match and a payment_id match", async () => {
    const t = await h.createTenant();
    const a = await paidInvoice(t);
    const m1 = await addMatch(t, {
      targetType: "journal",
      targetId: a.journalId,
      journalId: a.journalId,
      paymentId: null,
    });
    await h.sql(`UPDATE bank_transaction_matches SET status = 'pending' WHERE id = $1`, [m1]);
    await expect(voidPayment(t, a.paymentId)).rejects.toMatchObject({
      code: "PAYMENT_REVERSAL_REVIEW_REQUIRED",
    });
    await h.sql(`UPDATE bank_transaction_matches SET status = 'reversed' WHERE id = $1`, [m1]);

    await addMatch(t, {
      targetType: "receipt",
      targetId: null,
      journalId: null,
      paymentId: a.paymentId,
    });
    await expect(voidPayment(t, a.paymentId)).rejects.toMatchObject({
      code: "PAYMENT_REVERSAL_REVIEW_REQUIRED",
    });
    const s = await state(a.journalId);
    expect(s.je.reversed_by_entry_id).toBeNull();
  });

  it("refuses the void when the journal match is created through the real match route", async () => {
    const t = await h.createTenant();
    const base = `/api/companies/${t.company.id}`;
    // A bank account whose GL account is the payment account, so the payment journal is cash-side.
    const ba = await t.as.post(`${base}/bank-accounts`, {
      nameEn: "Main current",
      bankName: "Emirates NBD",
      currency: "AED",
    });
    expect(ba.status, ba.text).toBe(201);
    const a = await paidInvoice(t, ba.body.glAccountId as string);
    const imp = await t.as.post(`${base}/bank-statements/import`, {
      bankAccountId: ba.body.id,
      csvContent: ["Date,Description,Debit,Credit", "2026-09-01,GUARD DEPOSIT,,1050.00"].join("\n"),
      acknowledgeAmbiguity: true,
    });
    expect(imp.status, imp.text).toBe(201);
    const list = await t.as.get(`${base}/bank-statements/transactions?bankAccountId=${ba.body.id}`);
    expect(list.status, list.text).toBe(200);
    const lineId = (list.body as Array<{ id: string }>)[0].id;

    const before = await state(a.journalId);
    const m = await t.as.post(`${base}/bank-statements/${lineId}/match`, {
      matchedType: "journal",
      matchedId: a.journalId,
    });
    expect(m.status, m.text).toBe(201);
    const [match] = await h.sql<{ target_type: string; payment_id: string | null }>(
      `SELECT target_type, payment_id FROM bank_transaction_matches WHERE journal_entry_id = $1 AND status = 'active'`,
      [a.journalId]
    );
    expect(match.target_type).toBe("journal");

    await expect(voidPayment(t, a.paymentId)).rejects.toMatchObject({
      code: "PAYMENT_REVERSAL_REVIEW_REQUIRED",
      statusCode: 409,
    });
    expect(await state(a.journalId)).toEqual(before);

    const un = await t.as.delete(`${base}/bank-statements/${lineId}/match`);
    expect(un.status, un.text).toBe(200);
  });
});
