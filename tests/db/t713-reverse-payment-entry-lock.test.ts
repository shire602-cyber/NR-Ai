process.env.DB_POOL_MAX = process.env.DB_POOL_MAX || "8";

/**
 * T-713: voidBillPayment / reverseInvoicePayment check for a bank-match claim on the payment's
 * journal entry, then reverse it. The entry is now locked FOR UPDATE before that check, so a
 * concurrent journal-target match either lands first (the reversal is refused) or waits and then
 * fails on the reversed entry. The race needs real Postgres (skipped under PGlite); the
 * sequential guards run everywhere.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
/** Rounds per race test (T-745): a single race can pass by timing alone. */
const RACE_ROUNDS = 5;
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function setup(side: "out" | "in") {
  const t = await h.createTenant({ name: `T713${side}` });
  const bank = await t.as.post(`${base(t)}/bank-accounts`, {
    nameEn: "Main current",
    bankName: "Emirates NBD",
    currency: "AED",
  });
  expect(bank.status, bank.text).toBe(201);
  const imp = await t.as.post(`${base(t)}/bank-statements/import`, {
    bankAccountId: bank.body.id,
    csvContent: [
      "Date,Description,Debit,Credit",
      side === "out" ? "2026-10-18,PAY LINE,1050.00," : "2026-10-18,RECEIPT LINE,,1050.00",
    ].join("\n"),
    acknowledgeAmbiguity: true,
  });
  expect(imp.status, imp.text).toBe(201);
  const [line] = await h.sql<{ id: string }>(
    `SELECT id FROM bank_transactions WHERE company_id = $1`,
    [t.company.id]
  );
  return { t, lineId: line.id, glId: bank.body.glAccountId as string };
}

async function billPayment(t: Tenant, glId: string) {
  const created = await t.as.post(`${base(t)}/bills`, {
    vendor_name: "Lock Vendor LLC",
    vendor_trn: "100000000000003",
    bill_number: `B-${randomUUID().slice(0, 6)}`,
    bill_date: "2026-10-01",
    due_date: "2026-10-31",
    line_items: [{ description: "Service", quantity: 1, unit_price: 1000, vat_rate: 5 }],
  });
  expect(created.status, created.text).toBe(200);
  const billId = created.body.id as string;
  const appr = await t.as.post(`/api/bills/${billId}/approve`, {});
  expect(appr.status, appr.text).toBe(200);
  const p = await t.as.post(`/api/bills/${billId}/payments`, {
    payment_date: "2026-10-18",
    amount: 1050,
    payment_account_id: glId,
  });
  expect(p.status, p.text).toBeLessThan(300);
  const [row] = await h.sql<{ id: string }>(
    `SELECT id FROM bill_payments WHERE bill_id = $1 AND kind <> 'reversal'`,
    [billId]
  );
  const [je] = await h.sql<{ id: string }>(
    `SELECT id FROM journal_entries WHERE source = 'bill_payment' AND source_id = $1`,
    [row.id]
  );
  return { billId, paymentId: row.id, entryId: je.id };
}

async function invoicePayment(t: Tenant, glId: string) {
  const c = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Lock Customer LLC",
    date: "2026-10-01",
    dueDate: "2026-10-31",
    lines: [{ description: "Consulting", quantity: 1, unitPrice: 1000, vatRate: 5 }],
  });
  expect(c.status, c.text).toBe(200);
  const s = await t.as.patch(`/api/invoices/${c.body.id}/status`, { status: "sent" });
  expect(s.status, s.text).toBe(200);
  const p = await t.as.post(`${base(t)}/invoices/${c.body.id}/payments`, {
    date: "2026-10-18",
    method: "bank",
    paymentAccountId: glId,
    amount: 1050,
  });
  expect(p.status, p.text).toBe(201);
  const paymentId = p.body.payment.id as string;
  const [row] = await h.sql<{ journal_entry_id: string }>(
    `SELECT journal_entry_id FROM invoice_payments WHERE id = $1`,
    [paymentId]
  );
  return { paymentId, entryId: row.journal_entry_id };
}

const journalMatch = (t: Tenant, lineId: string, entryId: string) =>
  t.as.post(`${base(t)}/bank-statements/${lineId}/match`, {
    matchedType: "journal",
    matchedId: entryId,
  });

const liveMatches = (entryId: string) =>
  h.sql<{ id: string }>(
    `SELECT id FROM bank_transaction_matches WHERE journal_entry_id = $1
        AND status IN ('active','pending')`,
    [entryId]
  );

const reversedBy = async (entryId: string) =>
  (
    await h.sql<{ reversed_by_entry_id: string | null }>(
      `SELECT reversed_by_entry_id FROM journal_entries WHERE id = $1`,
      [entryId]
    )
  )[0].reversed_by_entry_id;

async function reverseInvoice(t: Tenant, paymentId: string) {
  const { reverseInvoicePayment } = await import("../../server/services/invoice-payment.service");
  return reverseInvoicePayment({
    companyId: t.company.id,
    paymentId,
    actorId: t.user.id,
    reason: "T-713",
  });
}

describe("T-713 reverse paths lock the payment entry before the bank-claim check", () => {
  it("bill: a journal-matched payment entry refuses the void (sequential guard)", async () => {
    const { t, lineId, glId } = await setup("out");
    const { billId, paymentId, entryId } = await billPayment(t, glId);
    const m = await journalMatch(t, lineId, entryId);
    expect(m.status, m.text).toBe(201);
    const v = await t.as.post(`/api/bills/${billId}/payments/${paymentId}/void`, {});
    expect(v.status, v.text).toBe(409);
    expect(JSON.stringify(v.body)).toContain("PAYMENT_BANK_MATCHED");
    expect(await reversedBy(entryId)).toBeNull();
  });

  it("invoice: a journal-matched payment entry refuses the reversal (sequential guard)", async () => {
    const { t, lineId, glId } = await setup("in");
    const { paymentId, entryId } = await invoicePayment(t, glId);
    const m = await journalMatch(t, lineId, entryId);
    expect(m.status, m.text).toBe(201);
    await expect(reverseInvoice(t, paymentId)).rejects.toBeDefined();
    expect(await reversedBy(entryId)).toBeNull();
    expect(await liveMatches(entryId)).toHaveLength(1);
  });

  it("bill: void racing a journal match never leaves a live match on a reversed entry", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    // One race can pass by luck of timing: repeat it, each round on a fresh payment.
    for (let round = 0; round < RACE_ROUNDS; round++) {
      const { t, lineId, glId } = await setup("out");
      const { billId, paymentId, entryId } = await billPayment(t, glId);
      const [v, m] = await Promise.all([
        t.as.post(`/api/bills/${billId}/payments/${paymentId}/void`, {}),
        journalMatch(t, lineId, entryId),
      ]);
      const summary = `round ${round}: ${v.status} ${v.text} | ${m.status} ${m.text}`;
      const reversed = (await reversedBy(entryId)) !== null;
      const live = (await liveMatches(entryId)).length;
      expect(reversed && live > 0, summary).toBe(false);
      // Exactly one side wins: the void (match refused) or the match (void refused 409).
      expect(
        v.status === 200 ? m.status >= 400 : v.status === 409 && m.status === 201,
        summary
      ).toBe(true);
      expect(reversed, summary).toBe(v.status === 200);
    }
  });

  it("invoice: reversal racing a journal match never leaves a live match on a reversed entry", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    for (let round = 0; round < RACE_ROUNDS; round++) {
      const { t, lineId, glId } = await setup("in");
      const { paymentId, entryId } = await invoicePayment(t, glId);
      const [rev, m] = await Promise.all([
        reverseInvoice(t, paymentId).then(
          (r) => ({ ok: r.reversed }),
          () => ({ ok: false })
        ),
        journalMatch(t, lineId, entryId),
      ]);
      const summary = `round ${round}: ${JSON.stringify(rev)} | ${m.status} ${m.text}`;
      const reversed = (await reversedBy(entryId)) !== null;
      const live = (await liveMatches(entryId)).length;
      expect(reversed && live > 0, summary).toBe(false);
      expect(rev.ok ? m.status >= 400 : m.status === 201, summary).toBe(true);
      expect(reversed, summary).toBe(rev.ok);
    }
  });
});
