/**
 * T-112: voiding a bill payment must date the negative 'reversal' bill_payments row with the date
 * the ledger kernel gave the GL reversal (the payment's own date when its period is open, today
 * when it is locked). Before the fix the row was always dated now(), so as-of A/P aging counted the
 * payment but not its reversal while GL 2010 had both, and aging disagreed with the GL.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";
import { dubaiIso } from "../helpers/dates";

const h = useHarness();
// One clock reading per test, so a run that crosses Dubai midnight cannot see two different days.
let nowMs = Date.now();
beforeEach(() => {
  nowMs = Date.now();
});
const daysAgo = (n: number) => dubaiIso(new Date(nowMs - n * 86_400_000));
const today = () => dubaiIso(new Date(nowMs));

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
    `SELECT to_char(payment_date + interval '4 hours', 'YYYY-MM-DD') AS d FROM bill_payments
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

/**
 * T-123 (Fable review of #387): the same as-of tie for the other things voidBillPayment reverses:
 * a vendor prepayment application and a vendor-credit (debit note) application. For these, open
 * bills (aging) less unapplied vendor credits must equal GL 2010 at every as-of date, before and
 * after the void.
 */
async function apReport(t: Tenant, asOf: string) {
  const r = await t.as.get(`/api/companies/${t.company.id}/bills/aging?as_of=${asOf}`);
  expect(r.status, r.text).toBe(200);
  const b = r.body;
  const aging =
    Number(b.current.amount) +
    Number(b.days_1_30.amount) +
    Number(b.days_31_60.amount) +
    Number(b.days_61_90.amount) +
    Number(b.days_90_plus.amount);
  return { aging, unapplied: Number(b.unapplied_credits) };
}

/** Aging less unapplied credits ties to GL 2010 at `asOf`; returns the figures for pinning. */
async function expectApTie(t: Tenant, asOf: string) {
  const { aging, unapplied } = await apReport(t, asOf);
  const gl = await gl2010(t, asOf);
  expect(aging - unapplied, `as of ${asOf}: aging ${aging} - unapplied ${unapplied}`).toBeCloseTo(
    gl,
    2
  );
  return { aging, unapplied, gl };
}

async function approvedBill(t: Tenant, number: string, extra: Record<string, unknown> = {}) {
  const b = await t.as.post(`/api/companies/${t.company.id}/bills`, {
    vendor_name: "Void Vendor LLC",
    bill_number: number,
    bill_date: daysAgo(60),
    due_date: daysAgo(30),
    line_items: [{ description: "Hosting", quantity: 1, unit_price: 1000, vat_rate: 0 }],
    ...extra,
  });
  expect(b.status, b.text).toBe(200);
  const a = await t.as.post(`/api/bills/${b.body.id}/approve`, {});
  expect(a.status, a.text).toBe(200);
  return b.body.id as string;
}

async function activeApplication(billId: string, kind: string) {
  const [row] = await h.sql<{ id: string }>(
    `SELECT id FROM bill_payments WHERE bill_id = $1 AND kind = $2 AND status = 'active'`,
    [billId, kind]
  );
  expect(row, `no active ${kind} row`).toBeTruthy();
  return row.id;
}

async function voidApplication(t: Tenant, billId: string, paymentId: string) {
  const v = await t.as.post(`/api/bills/${billId}/payments/${paymentId}/void`, {
    reason: "Applied in error",
  });
  expect(v.status, v.text).toBe(200);
}

// The column is a UTC wall-clock timestamp; the Dubai day is +4h (settlement's localDateSql).
async function reversalRowDate(billId: string, paymentId: string) {
  const [row] = await h.sql<{ d: string }>(
    `SELECT to_char(payment_date + interval '4 hours', 'YYYY-MM-DD') AS d FROM bill_payments
      WHERE bill_id = $1 AND kind = 'reversal' AND reverses_payment_id = $2`,
    [billId, paymentId]
  );
  return row.d;
}

async function lockThrough(t: Tenant, date: string) {
  const { lockPeriod } = await import("../../server/services/month-end.service");
  await lockPeriod(t.company.id, date, t.user.id, { lockType: "hard" });
}

/** Net debit minus credit (fils) of the company's posted lines on `code`. */
async function netFils(t: Tenant, code: string): Promise<number> {
  const [r] = await h.sql<{ n: string }>(
    `SELECT COALESCE(SUM(ROUND(jl.debit * 100) - ROUND(jl.credit * 100)), 0)::bigint AS n
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND a.code = $2`,
    [t.company.id, code]
  );
  return Number(r.n);
}

describe("T-123 vendor prepayment application void as-of consistency", () => {
  for (const locked of [false, true]) {
    it(`${locked ? "locked" : "open"} period: aging ties to GL 2010 before the application, between it and the void, and today`, async () => {
      const t = await h.createTenant();
      const billId = await approvedBill(t, `T123-PRE-${locked ? "LOCK" : "OPEN"}`);
      const pre = await t.as.post(`/api/companies/${t.company.id}/vendor-prepayments`, {
        vendor_name: "Void Vendor LLC",
        payment_date: daysAgo(50),
        amount: 1000,
      });
      expect(pre.status, pre.text).toBe(201);
      const app = await t.as.post(
        `/api/companies/${t.company.id}/vendor-prepayments/${pre.body.id}/apply`,
        { bill_id: billId, amount: 1000, date: daysAgo(40) }
      );
      expect(app.status, app.text).toBe(200);
      const paymentId = await activeApplication(billId, "prepayment");

      // Applied and not yet voided (the void has not happened): the bill is settled.
      expect(await expectApTie(t, daysAgo(20))).toMatchObject({ gl: 0, aging: 0, unapplied: 0 });

      if (locked) await lockThrough(t, daysAgo(35));
      await voidApplication(t, billId, paymentId);
      expect(await reversalRowDate(billId, paymentId)).toBe(locked ? today() : daysAgo(40));

      // Before the application: the bill is fully open.
      expect(await expectApTie(t, daysAgo(42))).toMatchObject({ gl: 1000, aging: 1000 });
      // Between the application and the void date.
      const between = await expectApTie(t, daysAgo(20));
      expect(between).toMatchObject({ gl: locked ? 0 : 1000, unapplied: 0 });
      // Today, after the void: the bill is open again either way.
      expect(await expectApTie(t, today())).toMatchObject({ gl: 1000, aging: 1000, unapplied: 0 });
    });
  }
});

describe("T-123 vendor credit (debit note) application void as-of consistency", () => {
  async function debitNote(
    t: Tenant,
    billId: string,
    extra: Record<string, unknown> = {}
  ): Promise<string> {
    const dn = await t.as.post(`/api/companies/${t.company.id}/debit-notes`, {
      bill_id: billId,
      note_date: daysAgo(45),
      reason: "Service credit",
      lines: [{ description: "Credit", amount: 600, vat_rate: 0 }],
      ...extra,
    });
    expect(dn.status, dn.text).toBe(201);
    return dn.body.id as string;
  }

  async function applyNote(t: Tenant, noteId: string, billId: string, amount: number) {
    const ap = await t.as.post(`/api/companies/${t.company.id}/debit-notes/${noteId}/apply`, {
      bill_id: billId,
      amount,
      date: daysAgo(40),
    });
    expect(ap.status, ap.text).toBe(200);
  }

  for (const locked of [false, true]) {
    it(`foreign-currency credit with a bill_credit_fx journal, ${locked ? "locked" : "open"} period: aging less unapplied credits ties to GL 2010 at every as-of`, async () => {
      const t = await h.createTenant();
      // Bill USD 1,000 @ 3.6725 = AED 3,672.50; note USD 600 @ 3.70 = AED 2,220.
      // Applying USD 400: bill side 1,469.00 vs note side 1,480.00 -> AED 11.00 FX loss journal
      // (Dr FX loss 5140 / Cr A/P 2010).
      const billId = await approvedBill(t, `T123-FX-${locked ? "LOCK" : "OPEN"}`, {
        currency: "USD",
        exchange_rate: "3.6725",
      });
      const noteId = await debitNote(t, billId, { currency: "USD", exchange_rate: "3.7" });
      await applyNote(t, noteId, billId, 400);
      const paymentId = await activeApplication(billId, "vendor_credit");
      const [fxJe] = await h.sql<{ n: string }>(
        `SELECT count(*)::text AS n FROM journal_entries
          WHERE company_id = $1 AND source = 'bill_credit_fx' AND source_id = $2`,
        [t.company.id, paymentId]
      );
      expect(Number(fxJe.n)).toBe(1);

      // Applied and not yet voided.
      expect(await expectApTie(t, daysAgo(20))).toMatchObject({ gl: 1463.5, unapplied: 740 });

      if (locked) await lockThrough(t, daysAgo(35));
      await voidApplication(t, billId, paymentId);
      expect(await reversalRowDate(billId, paymentId)).toBe(locked ? today() : daysAgo(40));
      // The void's own journal carries the same date as the row, and the FX legs net to zero.
      const [voidJe] = await h.sql<{ d: string }>(
        `SELECT to_char(date, 'YYYY-MM-DD') AS d FROM journal_entries
          WHERE company_id = $1 AND source = 'bill_payment_void' AND source_id = $2
            AND entry_kind = 'reversal'`,
        [t.company.id, paymentId]
      );
      expect(voidJe.d).toBe(locked ? today() : daysAgo(40));
      for (const code of ["4090", "5140"]) {
        expect(await netFils(t, code), `account ${code} nets to zero after the void`).toBe(0);
      }

      // After the note, before its application: bill open USD 1,000, note unapplied USD 600.
      expect(await expectApTie(t, daysAgo(42))).toMatchObject({ gl: 1452.5, unapplied: 2220 });
      // Between the application and the void date.
      expect(await expectApTie(t, daysAgo(20))).toMatchObject(
        locked ? { gl: 1463.5, unapplied: 740 } : { gl: 1452.5, unapplied: 2220 }
      );
      // Today, after the void.
      expect(await expectApTie(t, today())).toMatchObject({ gl: 1452.5, unapplied: 2220 });
    });
  }

  it("credit application with no journal entry: the reversal row falls back to now() and aging less unapplied credits still ties to GL 2010", async () => {
    const t = await h.createTenant();
    // AED bill 1,000, AED note 600, apply 400 at the bill's own rate: no FX difference, so the
    // application posts no journal and the void has nothing to reverse.
    const billId = await approvedBill(t, "T123-NOJE");
    const noteId = await debitNote(t, billId);
    await applyNote(t, noteId, billId, 400);
    const paymentId = await activeApplication(billId, "vendor_credit");
    const [pre] = await h.sql<{ n: string }>(
      `SELECT count(*)::text AS n FROM journal_entries
        WHERE company_id = $1 AND source = 'bill_credit_fx' AND source_id = $2`,
      [t.company.id, paymentId]
    );
    expect(Number(pre.n)).toBe(0);

    // Applied and not yet voided: open 600, unapplied 200, GL 1,000 - 600.
    expect(await expectApTie(t, daysAgo(20))).toMatchObject({
      gl: 400,
      aging: 600,
      unapplied: 200,
    });

    await voidApplication(t, billId, paymentId);
    const [post] = await h.sql<{ n: string }>(
      `SELECT count(*)::text AS n FROM journal_entries
        WHERE company_id = $1 AND source = 'bill_payment_void' AND source_id = $2`,
      [t.company.id, paymentId]
    );
    expect(Number(post.n)).toBe(0);
    for (const code of ["4090", "5140"]) {
      expect(await netFils(t, code), `account ${code} stays at zero`).toBe(0);
    }
    expect(await reversalRowDate(billId, paymentId)).toBe(today());

    // The application is still counted before today; today it is netted out.
    expect(await expectApTie(t, daysAgo(42))).toMatchObject({
      gl: 400,
      aging: 1000,
      unapplied: 600,
    });
    expect(await expectApTie(t, daysAgo(20))).toMatchObject({
      gl: 400,
      aging: 600,
      unapplied: 200,
    });
    expect(await expectApTie(t, today())).toMatchObject({ gl: 400, aging: 1000, unapplied: 600 });
  });
});

/**
 * T-150: the in-transaction creation of the FX accounts (4090 / 5140) while applying a foreign
 * currency debit note. accounts is UNIQUE (company_id, code): a plain INSERT made the loser of a
 * race roll back with 23505, and an archived 5140 collided the same way instead of saying so.
 */
describe("T-150 FX account creation while applying a debit note", () => {
  async function fxBillAndNote(t: Tenant, tag: string) {
    const billId = await approvedBill(t, `T150-${tag}`, {
      currency: "USD",
      exchange_rate: "3.6725",
    });
    const dn = await t.as.post(`/api/companies/${t.company.id}/debit-notes`, {
      bill_id: billId,
      note_date: daysAgo(45),
      reason: "Service credit",
      currency: "USD",
      exchange_rate: "3.7",
      lines: [{ description: "Credit", amount: 600, vat_rate: 0 }],
    });
    expect(dn.status, dn.text).toBe(201);
    return { billId, noteId: dn.body.id as string };
  }

  const apply = (t: Tenant, noteId: string, billId: string) =>
    t.as.post(`/api/companies/${t.company.id}/debit-notes/${noteId}/apply`, {
      bill_id: billId,
      amount: 400,
      date: daysAgo(40),
    });

  it("an archived 5140 fails the application with 422 ACCOUNT_INACTIVE, not 500", async () => {
    const t = await h.createTenant();
    const { billId, noteId } = await fxBillAndNote(t, "ARCH");
    await h.sql(
      `UPDATE accounts SET is_archived = true, is_active = false
        WHERE company_id = $1 AND code = '5140'`,
      [t.company.id]
    );
    const r = await apply(t, noteId, billId);
    expect(r.status, r.text).toBe(422);
    expect(r.body.code).toBe("ACCOUNT_INACTIVE");
    const [n] = await h.sql<{ n: string }>(
      `SELECT count(*)::text AS n FROM bill_payments WHERE bill_id = $1 AND kind = 'vendor_credit'`,
      [billId]
    );
    expect(Number(n.n)).toBe(0);
  });

  it("two concurrent applications on a chart without 4090/5140 both succeed", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const t = await h.createTenant();
    const a = await fxBillAndNote(t, "RACE-A");
    const b = await fxBillAndNote(t, "RACE-B");
    await h.sql(`DELETE FROM accounts WHERE company_id = $1 AND code IN ('4090', '5140')`, [
      t.company.id,
    ]);
    const [ra, rb] = await Promise.all([
      apply(t, a.noteId, a.billId),
      apply(t, b.noteId, b.billId),
    ]);
    expect(ra.status, ra.text).toBe(200);
    expect(rb.status, rb.text).toBe(200);
    const [n] = await h.sql<{ n: string }>(
      `SELECT count(*)::text AS n FROM accounts WHERE company_id = $1 AND code IN ('4090', '5140')`,
      [t.company.id]
    );
    expect(Number(n.n)).toBe(2);
    // Both applications booked their FX loss on the one shared 5140, each with its own journal.
    expect(await netFils(t, "5140")).toBe(2200);
    const [je] = await h.sql<{ n: string }>(
      `SELECT count(*)::text AS n FROM journal_entries
        WHERE company_id = $1 AND source = 'bill_credit_fx' AND status = 'posted'`,
      [t.company.id]
    );
    expect(Number(je.n)).toBe(2);
  });

  it("concurrent first creation through the non-transaction path returns one shared account", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const t = await h.createTenant();
    await h.sql(`DELETE FROM accounts WHERE company_id = $1 AND code = '5140'`, [t.company.id]);
    const { ensureAccountByCode } = await import("../../server/services/bill-posting.service");
    const got = await Promise.all(
      Array.from({ length: 4 }, () => ensureAccountByCode(t.company.id, "5140"))
    );
    expect(new Set(got.map((a) => a.id)).size).toBe(1);
    const [n] = await h.sql<{ n: string }>(
      `SELECT count(*)::text AS n FROM accounts WHERE company_id = $1 AND code = '5140'`,
      [t.company.id]
    );
    expect(Number(n.n)).toBe(1);
  });
});

/**
 * T-158: applying a vendor prepayment resolves the FX accounts only when there is an exchange
 * difference to book, so an archived 4090 / 5140 does not block an AED-only application.
 */
describe("T-158 AED-only prepayment application with archived FX accounts", () => {
  it("applies in full and posts no FX line", async () => {
    const t = await h.createTenant();
    const billId = await approvedBill(t, "T158-ARCH");
    await h.sql(
      `UPDATE accounts SET is_archived = true, is_active = false
        WHERE company_id = $1 AND code IN ('4090', '5140')`,
      [t.company.id]
    );
    const pre = await t.as.post(`/api/companies/${t.company.id}/vendor-prepayments`, {
      vendor_name: "Void Vendor LLC",
      payment_date: daysAgo(50),
      amount: 1000,
    });
    expect(pre.status, pre.text).toBe(201);
    const app = await t.as.post(
      `/api/companies/${t.company.id}/vendor-prepayments/${pre.body.id}/apply`,
      { bill_id: billId, amount: 1000, date: daysAgo(40) }
    );
    expect(app.status, app.text).toBe(200);
    expect(await netFils(t, "5140")).toBe(0);
    expect(await netFils(t, "4090")).toBe(0);
    await activeApplication(billId, "prepayment");
  });
});

/**
 * T-163: a foreign-currency prepayment application with an exchange difference resolves the FX
 * accounts inside the application's transaction (created on a chart without them; an archived one
 * fails the whole application with 422 and nothing is written).
 */
describe("T-163 foreign prepayment application with an exchange difference", () => {
  // Bill USD 1,000 @ 3.6725 = AED 3,672.50; prepayment USD 1,000 @ 3.70 = AED 3,700.00:
  // applying it in full is a 27.50 FX loss (Dr 5140 2,750 fils).
  async function setup(t: Tenant, tag: string) {
    const billId = await approvedBill(t, `T163-${tag}`, {
      currency: "USD",
      exchange_rate: "3.6725",
    });
    const pre = await t.as.post(`/api/companies/${t.company.id}/vendor-prepayments`, {
      vendor_name: "Void Vendor LLC",
      payment_date: daysAgo(50),
      amount: 1000,
      currency: "USD",
      exchange_rate: "3.7",
    });
    expect(pre.status, pre.text).toBe(201);
    const apply = () =>
      t.as.post(`/api/companies/${t.company.id}/vendor-prepayments/${pre.body.id}/apply`, {
        bill_id: billId,
        amount: 1000,
        date: daysAgo(40),
      });
    return { billId, apply };
  }

  async function countJe(t: Tenant): Promise<number> {
    const [r] = await h.sql<{ n: string }>(
      `SELECT count(*)::text AS n FROM journal_entries WHERE company_id = $1`,
      [t.company.id]
    );
    return Number(r.n);
  }

  it("on a chart without 4090/5140 the application creates the account and posts a balanced FX line", async () => {
    const t = await h.createTenant();
    const { billId, apply } = await setup(t, "NEW");
    await h.sql(`DELETE FROM accounts WHERE company_id = $1 AND code IN ('4090', '5140')`, [
      t.company.id,
    ]);
    const r = await apply();
    expect(r.status, r.text).toBe(200);
    await activeApplication(billId, "prepayment");
    const [n] = await h.sql<{ n: string }>(
      `SELECT count(*)::text AS n FROM accounts WHERE company_id = $1 AND code IN ('4090', '5140')`,
      [t.company.id]
    );
    expect(Number(n.n)).toBe(2);
    expect(await netFils(t, "5140")).toBe(2750);
    expect(await netFils(t, "4090")).toBe(0);
    // Every posted entry balances (A/P 3,672.50 + FX loss 27.50 = advances 3,700.00).
    const [bal] = await h.sql<{ d: string; c: string }>(
      `SELECT SUM(ROUND(jl.debit * 100))::bigint AS d, SUM(ROUND(jl.credit * 100))::bigint AS c
         FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
        WHERE je.company_id = $1 AND je.status = 'posted'`,
      [t.company.id]
    );
    expect(bal.d).toBe(bal.c);
  });

  it("with 5140 archived the application fails with 422 and rolls back completely", async () => {
    const t = await h.createTenant();
    const { billId, apply } = await setup(t, "ARCH");
    await h.sql(
      `UPDATE accounts SET is_archived = true, is_active = false
        WHERE company_id = $1 AND code = '5140'`,
      [t.company.id]
    );
    const before = await countJe(t);
    const r = await apply();
    expect(r.status, r.text).toBe(422);
    expect(r.body.code).toBe("ACCOUNT_INACTIVE");
    const [n] = await h.sql<{ n: string }>(
      `SELECT count(*)::text AS n FROM bill_payments WHERE bill_id = $1 AND kind = 'prepayment'`,
      [billId]
    );
    expect(Number(n.n)).toBe(0);
    expect(await countJe(t)).toBe(before);
    expect(await netFils(t, "5140")).toBe(0);
  });
});
