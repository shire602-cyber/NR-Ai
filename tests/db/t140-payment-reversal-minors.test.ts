/**
 * T-140: review follow-ups to T-124 (voiding an invoice payment whose journal is already reversed).
 *  - the "existing reversal" must really reverse this payment's journal (kind and link), not just
 *    be some posted, un-reversed entry;
 *  - bad-debt relief recovery undone by the void lands on the later of the existing GL reversal
 *    day (explicit date or not; the settlement reversal row uses it too) and the recovery's own
 *    date, or by the kernel's undated rule when that day is locked.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";
import { dubaiDaysAgo, dubaiToday } from "../helpers/dates";

const h = useHarness();

const PAID = "2026-09-01";
const GL_REVERSED = "2026-09-20";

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
  // Dates come from the clock so the lock and "today" cases hold whenever the suite runs.
  const D = {
    invoice: dubaiDaysAgo(420), // relief needs more than six months after supply
    writtenOff: dubaiDaysAgo(100),
    claimed: dubaiDaysAgo(95),
    paid: dubaiDaysAgo(70),
    glReversed: dubaiDaysAgo(50),
    explicit: dubaiDaysAgo(30),
    // A receipt dated before the claim: its recovery is dated at the claim.
    earlyPaid: dubaiDaysAgo(110),
  };

  async function reliefSetup(paymentDate: string, amount = 300) {
    const t = await h.createTenant({ name: "T140Relief", planId: "professional" });
    const c = await t.as.post(`/api/companies/${t.company.id}/customer-contacts`, {
      name: "Acme LLC",
      email: "ap@acme.example",
    });
    expect(c.status, c.text).toBeLessThan(300);
    const i = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
      contactId: c.body.id,
      placeOfSupplyEmirate: "dubai",
      date: D.invoice,
      lines: [{ description: "Work", quantity: 1, unitPrice: 1000, vatRate: 5 }],
    });
    expect(i.status, i.text).toBe(200);
    expect((await t.as.patch(`/api/invoices/${i.body.id}/status`, { status: "sent" })).status).toBe(
      200
    );
    const w = await t.as.post(`/api/companies/${t.company.id}/invoices/${i.body.id}/write-off`, {
      date: D.writtenOff,
      reason: "Insolvency",
    });
    expect(w.status, w.text).toBe(201);
    const claim = await t.as.post(`/api/companies/${t.company.id}/vat/bad-debt-relief`, {
      invoiceId: i.body.id,
      claimDate: D.claimed,
      writtenOff: true,
      customerNotified: true,
      customerNotifiedAt: D.writtenOff,
    });
    expect(claim.status, claim.text).toBe(201);
    const bank = await accountByCode(t, "1020");
    const pay = await t.as.post(`/api/companies/${t.company.id}/invoices/${i.body.id}/payments`, {
      amount,
      date: paymentDate,
      paymentAccountId: bank.id,
    });
    expect(pay.status, pay.text).toBe(201);
    return { t, invoiceId: i.body.id as string, paymentId: pay.body.payment.id as string };
  }

  const recoveryReversalDates = async (t: Tenant) =>
    (
      await h.sql<{ d: string }>(
        `SELECT to_char(je.date, 'YYYY-MM-DD') AS d
           FROM journal_entries je
          WHERE je.company_id = $1 AND je.source = 'vat_bad_debt_relief' AND je.entry_kind = 'reversal'
          ORDER BY je.date`,
        [t.company.id]
      )
    ).map((r) => r.d);

  it("an explicit date does not move the recovery away from the existing GL reversal", async () => {
    const { t, invoiceId, paymentId } = await reliefSetup(D.paid);
    await reverseElsewhere(t, paymentId, D.glReversed);
    const out = await voidPayment(t, paymentId, D.explicit);
    expect(out.reversed).toBe(true);
    expect(out.reversalDate).toBe(D.glReversed);
    const rows = await paymentRows(invoiceId);
    expect(rows.find((r) => r.method === "payment_reversal")!.d).toBe(D.glReversed);
    const dates = await recoveryReversalDates(t);
    expect(dates.length).toBeGreaterThan(0);
    // Same day (hence same VAT period) as the settlement reversal row, not the explicit date.
    expect(dates).toEqual(dates.map(() => D.glReversed));
  }, 300_000);

  it("with no date the recovery is undone on the day of the existing GL reversal", async () => {
    const { t, invoiceId, paymentId } = await reliefSetup(D.paid);
    await reverseElsewhere(t, paymentId, D.glReversed);
    const out = await voidPayment(t, paymentId);
    expect(out.reversed).toBe(true);
    expect(out.reversalDate).toBe(D.glReversed);
    const rows = await paymentRows(invoiceId);
    expect(rows.find((r) => r.method === "payment_reversal")!.d).toBe(D.glReversed);
    const dates = await recoveryReversalDates(t);
    expect(dates.length).toBeGreaterThan(0);
    expect(dates).toEqual(dates.map(() => D.glReversed));
  }, 300_000);

  it("a receipt dated before the claim (recovery dated at the claim, GL reversed on the receipt date) still voids", async () => {
    const { t, paymentId } = await reliefSetup(D.earlyPaid);
    const recovery = await h.sql<{ d: string }>(
      `SELECT to_char(date, 'YYYY-MM-DD') AS d FROM journal_entries
        WHERE company_id = $1 AND source = 'vat_bad_debt_relief' AND entry_kind <> 'reversal'
          AND split_part(idempotency_key, ':', 3) = 'recover'`,
      [t.company.id]
    );
    expect(recovery.map((r) => r.d)).toEqual([D.claimed]);
    await reverseElsewhere(t, paymentId, D.earlyPaid);
    expect((await voidPayment(t, paymentId)).reversed).toBe(true);
    // Never before the recovery it reverses.
    expect(await recoveryReversalDates(t)).toEqual([D.claimed]);
  }, 300_000);

  it("a GL reversal in a locked period does not block the void; the recovery is undone by the kernel's undated rule", async () => {
    const { t, invoiceId, paymentId } = await reliefSetup(D.paid);
    await reverseElsewhere(t, paymentId, D.glReversed);
    const { lockPeriod } = await import("../../server/services/month-end.service");
    // Lock everything up to the end of the month of the GL reversal (a past month).
    const [{ e }] = await h.sql<{ e: string }>(
      `SELECT to_char(date_trunc('month', $1::date) + interval '1 month - 1 day', 'YYYY-MM-DD') AS e`,
      [D.glReversed]
    );
    expect(e < dubaiToday()).toBe(true);
    await lockPeriod(t.company.id, e, t.user.id, { lockType: "hard", lockScope: "through" });
    const out = await voidPayment(t, paymentId);
    expect(out.reversed).toBe(true);
    expect((await paymentRows(invoiceId)).some((r) => r.method === "payment_reversal")).toBe(true);
    // The locked days are skipped: the recovery reversal lands in the open period.
    const dates = await recoveryReversalDates(t);
    expect(dates.length).toBeGreaterThan(0);
    expect(dates.every((d) => d > e)).toBe(true);
  }, 300_000);

  /** Relief entries matching `where`, with the Dubai day and the net system-VAT credit in fils. */
  const vatEntries = (t: Tenant, where: string) =>
    h
      .sql<{ d: string; vat: string }>(
        `SELECT to_char(je.date, 'YYYY-MM-DD') AS d,
                ROUND(COALESCE(SUM(jl.credit - jl.debit), 0) * 100) AS vat
           FROM journal_entries je
           JOIN journal_lines jl ON jl.entry_id = je.id AND jl.system_vat
          WHERE je.company_id = $1 AND je.source = 'vat_bad_debt_relief' AND ${where}
          GROUP BY je.id, je.date ORDER BY je.date, je.id`,
        [t.company.id]
      )
      .then((rows) => rows.map((r) => ({ d: r.d, vat: Number(r.vat) })));

  /** Hard "through" lock up to the end of the month of `date` (a past month). */
  async function lockThroughMonthOf(t: Tenant, date: string) {
    const { lockPeriod } = await import("../../server/services/month-end.service");
    const [{ e }] = await h.sql<{ e: string }>(
      `SELECT to_char(date_trunc('month', $1::date) + interval '1 month - 1 day', 'YYYY-MM-DD') AS e`,
      [date]
    );
    expect(e < dubaiToday()).toBe(true);
    await lockPeriod(t.company.id, e, t.user.id, { lockType: "hard", lockScope: "through" });
    return e;
  }

  it("a VAT return filed over the GL reversal day (no period lock): the recovery is undone on the next open day", async () => {
    const { t, paymentId } = await reliefSetup(D.paid);
    await reverseElsewhere(t, paymentId, D.glReversed);
    // Filed over the recovery's own day and the GL reversal day: the kernel's undated rule
    // (locks only) would put the reversal back on the recovery day and fail with VAT_PERIOD_FILED.
    const filedEnd = dubaiDaysAgo(45);
    await h.sql(
      `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status, created_by)
       VALUES ($1, $2::date, $3::date, ($3::date + 28), 'filed', $4)`,
      [t.company.id, dubaiDaysAgo(75), filedEnd, t.user.id]
    );
    const out = await voidPayment(t, paymentId);
    expect(out.reversed).toBe(true);
    const next = dubaiDaysAgo(44);
    expect(await recoveryReversalDates(t)).toEqual([next]);
  }, 300_000);

  it("a VAT return filed early over today leaves no open day: 409 RELIEF_UNDO_NO_OPEN_DAY and nothing is posted", async () => {
    const { t, invoiceId, paymentId } = await reliefSetup(D.paid);
    await reverseElsewhere(t, paymentId, D.glReversed);
    // Filed early: the period runs from before the GL reversal to well after today.
    await h.sql(
      `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status, created_by)
       VALUES ($1, $2::date, $3::date + 20, ($3::date + 48), 'filed', $4)`,
      [t.company.id, dubaiDaysAgo(75), dubaiToday(), t.user.id]
    );
    const snapshot = async () => ({
      entries: await h.sql(
        `SELECT id, status, reversed_by_entry_id FROM journal_entries WHERE company_id = $1 ORDER BY id`,
        [t.company.id]
      ),
      payments: await paymentRows(invoiceId),
      claims: await h.sql(
        `SELECT id, status, reversal_entry_id FROM bad_debt_relief_claims WHERE company_id = $1 ORDER BY id`,
        [t.company.id]
      ),
    });
    const before = await snapshot();
    await expect(voidPayment(t, paymentId)).rejects.toMatchObject({
      code: "RELIEF_UNDO_NO_OPEN_DAY",
      httpStatus: 409,
    });
    expect(await snapshot()).toEqual(before);
    expect((await paymentRows(invoiceId)).some((r) => r.method === "payment_reversal")).toBe(false);
  }, 300_000);

  /** Every ledger and settlement row the void could touch, whole rows (so any change shows). */
  const fullSnapshot = async (t: Tenant, invoiceId: string) => ({
    entries: await h.sql(
      `SELECT to_jsonb(je) AS r FROM journal_entries je WHERE je.company_id = $1 ORDER BY je.id`,
      [t.company.id]
    ),
    lines: await h.sql(
      `SELECT to_jsonb(jl) AS r FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
        WHERE je.company_id = $1 ORDER BY jl.id`,
      [t.company.id]
    ),
    invoice: await h.sql(`SELECT to_jsonb(i) AS r FROM invoices i WHERE i.id = $1`, [invoiceId]),
    payments: await h.sql(
      `SELECT to_jsonb(p) AS r FROM invoice_payments p WHERE p.invoice_id = $1 ORDER BY p.id`,
      [invoiceId]
    ),
    claims: await h.sql(
      `SELECT to_jsonb(c) AS r FROM bad_debt_relief_claims c WHERE c.company_id = $1 ORDER BY c.id`,
      [t.company.id]
    ),
  });

  /** Lock every day through today (a hard or soft "through" lock). */
  async function lockThroughToday(t: Tenant, lockType: "hard" | "soft") {
    const { lockPeriod } = await import("../../server/services/month-end.service");
    await lockPeriod(t.company.id, dubaiToday(), t.user.id, { lockType, lockScope: "through" });
  }

  it("a hard lock covering today leaves no open day: 409 RELIEF_UNDO_NO_OPEN_DAY and nothing changes", async () => {
    const { t, invoiceId, paymentId } = await reliefSetup(D.paid);
    await reverseElsewhere(t, paymentId, D.glReversed);
    await lockThroughToday(t, "hard");
    const before = await fullSnapshot(t, invoiceId);
    await expect(voidPayment(t, paymentId)).rejects.toMatchObject({
      code: "RELIEF_UNDO_NO_OPEN_DAY",
      httpStatus: 409,
    });
    expect(await fullSnapshot(t, invoiceId)).toEqual(before);
  }, 300_000);

  it("a soft lock covering today: refused with PERIOD_SOFT_LOCKED (canOverride) without a reason, posts on today with one", async () => {
    const { t, invoiceId, paymentId } = await reliefSetup(D.paid);
    await reverseElsewhere(t, paymentId, D.glReversed);
    await lockThroughToday(t, "soft");
    const { withPeriodLockRequest } = await import("../../server/services/period-lock.service");
    const asCloser = (reason?: string) =>
      ({
        header: (n: string) => (n.toLowerCase() === "x-period-lock-reason" ? reason : undefined),
        user: { id: t.user.id },
      }) as never;
    const before = await fullSnapshot(t, invoiceId);
    const refused = await withPeriodLockRequest(asCloser(), () => voidPayment(t, paymentId)).catch(
      (e) => e
    );
    expect(refused.code).toBe("PERIOD_SOFT_LOCKED");
    expect(refused.statusCode).toBe(403);
    expect(refused.details).toMatchObject({ canOverride: true });
    expect((await paymentRows(invoiceId)).some((r) => r.method === "payment_reversal")).toBe(false);
    expect(await recoveryReversalDates(t)).toEqual([]);
    expect(await fullSnapshot(t, invoiceId)).toEqual(before);

    const out = await withPeriodLockRequest(asCloser(encodeURIComponent("Customer bounced")), () =>
      voidPayment(t, paymentId)
    );
    expect(out.reversed).toBe(true);
    expect(await recoveryReversalDates(t)).toEqual([dubaiToday()]);
  }, 300_000);

  it("a legacy-closed claim whose GL reversal is in a hard-locked period still voids (undone on an open day)", async () => {
    // Full receipt: the claim is closed by the receipt's recovery entry.
    const { t, paymentId } = await reliefSetup(D.paid, 1050);
    // Make it look like the old callback: the closing entry is a plain reversal of the claim
    // journal with no payment id in its key.
    await h.sql(
      `UPDATE journal_entries je SET idempotency_key = 'legacy:' || je.id::text,
              reversed_entry_id = c.journal_entry_id
         FROM bad_debt_relief_claims c
        WHERE c.company_id = $1 AND je.id = c.reversal_entry_id AND je.company_id = c.company_id`,
      [t.company.id]
    );
    await reverseElsewhere(t, paymentId, D.glReversed);
    const e = await lockThroughMonthOf(t, D.glReversed);
    const out = await voidPayment(t, paymentId);
    expect(out.reversed).toBe(true);
    const undos = await vatEntries(t, `split_part(je.idempotency_key, ':', 4) = 'legacy-undo'`);
    expect(undos).toHaveLength(1);
    // The locked days are skipped: the undo lands on today, the first open day.
    expect(undos[0].d).toBe(dubaiToday());
    expect(undos[0].d > e).toBe(true);
    // It reverses the full-receipt recovery of the 50.00 VAT (a credit): a 5000-fil debit.
    expect(undos[0].vat).toBe(-5000);
  }, 300_000);

  it("a surviving receipt's allocation delta is posted on an open day when the removed receipt's GL reversal is locked", async () => {
    const { t, invoiceId, paymentId } = await reliefSetup(D.paid);
    const bank = await accountByCode(t, "1020");
    const second = await t.as.post(
      `/api/companies/${t.company.id}/invoices/${invoiceId}/payments`,
      {
        amount: 300,
        date: dubaiDaysAgo(65),
        paymentAccountId: bank.id,
      }
    );
    expect(second.status, second.text).toBe(201);
    await reverseElsewhere(t, paymentId, D.glReversed);
    const e = await lockThroughMonthOf(t, D.glReversed);
    const out = await voidPayment(t, paymentId);
    expect(out.reversed).toBe(true);
    // The surviving receipt moves up to the removed receipt's slot of the relief (a 1-fil delta).
    const delta = await vatEntries(
      t,
      `split_part(je.idempotency_key, ':', 4) = '${second.body.payment.id}'
       AND split_part(je.idempotency_key, ':', 5) = 'reconcile'`
    );
    expect(delta).toHaveLength(1);
    expect(delta[0].d).toBe(dubaiToday());
    expect(delta[0].d > e).toBe(true);
    expect(delta[0].vat).toBe(1);
  }, 300_000);
});
