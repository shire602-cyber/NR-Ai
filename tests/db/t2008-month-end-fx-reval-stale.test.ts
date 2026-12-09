/**
 * T-2008: month-end step 11 (control accounts) also compares the revaluation stored in the GL
 * (the aging report's fxRevaluation) with what the FX exposure engine computes for the period
 * end. A payment back-dated on or before the revaluation date after the revaluation ran makes
 * the stored revaluation stale; the control tie can still pass, so the step is flagged.
 * Reporting only: no journal is posted or changed.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, sql, useHarness, type Tenant } from "./harness";

const h = useHarness();
const STALE = "FX revaluation is out of date: undo it and run it again";

async function tenant(name: string): Promise<Tenant> {
  return h.createTenant({
    name,
    planId: "professional",
    companyColumns: { trn_vat_number: "100000000000003", emirate: "dubai" },
  });
}

async function rate(t: Tenant, r: number, effectiveDate: string, currency = "USD") {
  const x = await t.as.post(`/api/companies/${t.company.id}/exchange-rates`, {
    fromCurrency: currency,
    rate: r,
    effectiveDate,
  });
  expect(x.status, x.text).toBeLessThan(300);
}

let lastRevaluationId = "";

async function revaluedUsdInvoice(t: Tenant) {
  const cid = t.company.id;
  await rate(t, 3.6725, "2026-10-01");
  const inv = await t.as.post(`/api/companies/${cid}/invoices`, {
    customerName: "Acme LLC",
    placeOfSupplyEmirate: "dubai",
    date: "2026-10-02",
    currency: "USD",
    exchangeRate: 3.6725,
    lines: [
      {
        description: "Export consulting",
        quantity: 1,
        unitPrice: 1000,
        vatRate: 0,
        vatSupplyType: "zero_rated",
      },
    ],
  });
  expect(inv.status, inv.text).toBe(200);
  const sent = await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" });
  expect(sent.status, sent.text).toBe(200);
  await rate(t, 3.69, "2026-10-31");
  const run = await t.as.post(`/api/companies/${cid}/exchange-rates/revalue`, {
    asOf: "2026-10-31",
  });
  expect(run.status, run.text).toBe(201);
  lastRevaluationId = run.body.revaluation.id as string;
  return inv.body.id as string;
}

async function step11(t: Tenant) {
  const res = await t.as.get(`/api/companies/${t.company.id}/month-end/checklist?period=2026-10`);
  expect(res.status, res.text).toBe(200);
  const item = (res.body.checklist as Array<Record<string, any>>).find(
    (c) => c.key === "control_accounts"
  )!;
  return item;
}

function expectStaleNote(item: Record<string, any>) {
  expect(item.notes).toEqual([
    { text: STALE, copy: { key: "monthEnd.controls.fxStale", params: {} } },
  ]);
  // The details sentence stays a parseable template (localised separately from the note).
  expect(item.copy.details).not.toBeNull();
}

/** A stale October: revalued USD invoice, then a payment back-dated before the revaluation. */
async function staleOctober(t: Tenant) {
  const invoiceId = await revaluedUsdInvoice(t);
  const bank = await accountByCode(t, "1020");
  const pay = await t.as.post(`/api/companies/${t.company.id}/invoices/${invoiceId}/payments`, {
    amount: 1000,
    date: "2026-10-15",
    paymentAccountId: bank.id,
  });
  expect(pay.status, pay.text).toBe(201);
}

async function journalCount(t: Tenant): Promise<number> {
  const rows = await sql<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM journal_entries WHERE company_id = $1`,
    [t.company.id]
  );
  return Number(rows[0].n);
}

describe("T-2008 month-end step 11 stale FX revaluation", () => {
  it("flags the step when a payment is back-dated before the revaluation date", async () => {
    const t = await tenant("StaleReval");
    const invoiceId = await revaluedUsdInvoice(t);
    const before = await step11(t);
    expect(before.status, before.details).toBe("complete");

    const bank = await accountByCode(t, "1020");
    const pay = await t.as.post(`/api/companies/${t.company.id}/invoices/${invoiceId}/payments`, {
      amount: 1000,
      date: "2026-10-15",
      paymentAccountId: bank.id,
    });
    expect(pay.status, pay.text).toBe(201);

    const entriesBefore = await journalCount(t);
    const after = await step11(t);
    expect(after.status).toBe("incomplete");
    expectStaleNote(after);
    expect(after.actionHref).toBe("/exchange-rates?tab=revaluation");
    expect(after.ties.find((x: any) => x.key === "receivables").fxRevaluationStale).toBe(true);
    // Reporting only: reading the checklist posts nothing.
    expect(await journalCount(t)).toBe(entriesBefore);
  });

  it("flags the payables tie when a bill payment is back-dated before the revaluation date", async () => {
    const t = await tenant("StaleRevalAp");
    const cid = t.company.id;
    await rate(t, 3.6725, "2026-10-01");
    const bill = await t.as.post(`/api/companies/${cid}/bills`, {
      vendor_name: "US Supplier",
      bill_number: "B-STALE-1",
      bill_date: "2026-10-03",
      due_date: "2026-12-31",
      currency: "USD",
      exchange_rate: 3.6725,
      line_items: [{ description: "Hosting", quantity: 1, unit_price: 500, vat_rate: 0 }],
    });
    expect(bill.status, bill.text).toBe(200);
    const ap = await t.as.post(`/api/bills/${bill.body.id}/approve`, {});
    expect(ap.status, ap.text).toBe(200);
    await rate(t, 3.69, "2026-10-31");
    const run = await t.as.post(`/api/companies/${cid}/exchange-rates/revalue`, {
      asOf: "2026-10-31",
    });
    expect(run.status, run.text).toBe(201);

    // Fresh: the stored A/P revaluation equals minus the engine's payable figure.
    const { computeFxExposure } = await import("../../server/services/fx/exposure");
    const exposure = await computeFxExposure(cid, "2026-10-31");
    expect(exposure.totals.payableFils).not.toBe(0);
    const apRep = await t.as.get(`/api/companies/${cid}/reports/aged-payables?asOf=2026-10-31`);
    expect(Math.round(apRep.body.fxRevaluation * 100)).toBe(-exposure.totals.payableFils);
    const before = await step11(t);
    expect(before.status, before.details).toBe("complete");

    const bank = await accountByCode(t, "1020");
    const pay = await t.as.post(`/api/bills/${bill.body.id}/payments`, {
      payment_date: "2026-10-15",
      amount: 500,
      payment_account_id: bank.id,
      exchange_rate: "3.6725",
    });
    expect(pay.status, pay.text).toBe(200);

    const after = await step11(t);
    expect(after.status).toBe("incomplete");
    expectStaleNote(after);
    expect(after.ties.find((x: any) => x.key === "payables").fxRevaluationStale).toBe(true);
    expect(after.ties.find((x: any) => x.key === "receivables").fxRevaluationStale).toBe(false);
  });

  it("passes with no back-dating", async () => {
    const t = await tenant("FreshReval");
    await revaluedUsdInvoice(t);
    const item = await step11(t);
    expect(item.status, item.details).toBe("complete");
    expect(item.notes).toBeUndefined();
    for (const x of item.ties) expect(x.fxRevaluationStale ?? false).toBe(false);
  });

  it("passes with no foreign balances", async () => {
    const t = await tenant("NoForeign");
    const inv = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
      customerName: "Acme LLC",
      placeOfSupplyEmirate: "dubai",
      date: "2026-10-02",
      lines: [{ description: "Job", quantity: 1, unitPrice: 1000, vatRate: 5 }],
    });
    expect(inv.status, inv.text).toBe(200);
    const sent = await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" });
    expect(sent.status, sent.text).toBe(200);
    const item = await step11(t);
    expect(item.status, item.details).toBe("complete");
    expect(item.notes).toBeUndefined();
  });

  it("an open USD invoice whose closing rate moved with no revaluation run is left to step 10", async () => {
    const t = await tenant("NeverRevalued");
    const cid = t.company.id;
    await rate(t, 3.6725, "2026-10-01");
    const inv = await t.as.post(`/api/companies/${cid}/invoices`, {
      customerName: "Acme LLC",
      placeOfSupplyEmirate: "dubai",
      date: "2026-10-02",
      currency: "USD",
      exchangeRate: 3.6725,
      lines: [
        {
          description: "Export consulting",
          quantity: 1,
          unitPrice: 1000,
          vatRate: 0,
          vatSupplyType: "zero_rated",
        },
      ],
    });
    expect(inv.status, inv.text).toBe(200);
    const sent = await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" });
    expect(sent.status, sent.text).toBe(200);
    await rate(t, 3.69, "2026-10-31");
    const item = await step11(t);
    expect(item.status, item.details).toBe("complete");
    expect(item.notes).toBeUndefined();
    expect(item.ties.find((x: any) => x.key === "receivables").fxRevaluationStale).toBe(false);
  });

  it("a payment dated after the revaluation date leaves October complete", async () => {
    const t = await tenant("LaterPayment");
    const invoiceId = await revaluedUsdInvoice(t);
    const bank = await accountByCode(t, "1020");
    const pay = await t.as.post(`/api/companies/${t.company.id}/invoices/${invoiceId}/payments`, {
      amount: 1000,
      date: "2026-11-05",
      paymentAccountId: bank.id,
    });
    expect(pay.status, pay.text).toBe(201);
    const item = await step11(t);
    expect(item.status, item.details).toBe("complete");
    expect(item.notes).toBeUndefined();
  });

  it("flags an invoice voided after the revaluation", async () => {
    const t = await tenant("VoidAfterReval");
    const invoiceId = await revaluedUsdInvoice(t);
    const voided = await t.as.patch(`/api/invoices/${invoiceId}/status`, { status: "void" });
    expect(voided.status, voided.text).toBe(200);
    const item = await step11(t);
    expect(item.status).toBe("incomplete");
    expectStaleNote(item);
  });

  it("flags a stale revaluation whose stored figure nets to zero (EUR gain, GBP loss)", async () => {
    const t = await tenant("NetZero");
    const cid = t.company.id;
    await rate(t, 4, "2026-10-01", "EUR");
    await rate(t, 5, "2026-10-01", "GBP");
    const make = async (currency: string, exchangeRate: number) => {
      const inv = await t.as.post(`/api/companies/${cid}/invoices`, {
        customerName: `${currency} Customer LLC`,
        placeOfSupplyEmirate: "dubai",
        date: "2026-10-02",
        currency,
        exchangeRate,
        lines: [
          {
            description: "Export consulting",
            quantity: 1,
            unitPrice: 1000,
            vatRate: 0,
            vatSupplyType: "zero_rated",
          },
        ],
      });
      expect(inv.status, inv.text).toBe(200);
      const sent = await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" });
      expect(sent.status, sent.text).toBe(200);
      return inv.body.id as string;
    };
    const eurInvoice = await make("EUR", 4);
    await make("GBP", 5);
    // A USD bill gives the revaluation a payables line, so the run posts even though the EUR gain
    // and the GBP loss net to zero on 1040 (the stored A/R figure is 0 with an active run).
    await rate(t, 3.6725, "2026-10-01");
    const bill = await t.as.post(`/api/companies/${cid}/bills`, {
      vendor_name: "US Supplier",
      bill_number: "B-NETZERO-1",
      bill_date: "2026-10-03",
      due_date: "2026-12-31",
      currency: "USD",
      exchange_rate: 3.6725,
      line_items: [{ description: "Hosting", quantity: 1, unit_price: 500, vat_rate: 0 }],
    });
    expect(bill.status, bill.text).toBe(200);
    const ap = await t.as.post(`/api/bills/${bill.body.id}/approve`, {});
    expect(ap.status, ap.text).toBe(200);
    await rate(t, 3.69, "2026-10-31");
    await rate(t, 4.1, "2026-10-31", "EUR"); // +100 AED
    await rate(t, 4.9, "2026-10-31", "GBP"); // -100 AED
    const run = await t.as.post(`/api/companies/${cid}/exchange-rates/revalue`, {
      asOf: "2026-10-31",
    });
    expect(run.status, run.text).toBe(201);
    const arRep = await t.as.get(`/api/companies/${cid}/reports/aged-receivables?asOf=2026-10-31`);
    expect(arRep.body.fxRevaluation).toBe(0);
    const fresh = await step11(t);
    expect(fresh.status, fresh.details).toBe("complete");

    const bank = await accountByCode(t, "1020");
    const pay = await t.as.post(`/api/companies/${cid}/invoices/${eurInvoice}/payments`, {
      amount: 1000,
      date: "2026-10-15",
      paymentAccountId: bank.id,
    });
    expect(pay.status, pay.text).toBe(201);
    const after = await step11(t);
    expect(after.status).toBe("incomplete");
    expectStaleNote(after);
  });

  it("the stale note reaches the 422 payload and the lock snapshot; a soft lock still flags", async () => {
    const t = await tenant("StaleLock");
    await staleOctober(t);
    const url = `/api/companies/${t.company.id}/month-end/lock-period`;
    const body = { periodEnd: "2026-10-31", lockType: "soft", lockScope: "through" };
    const refused = await t.as.post(url, body);
    expect(refused.status, refused.text).toBe(422);
    expect(refused.body.code).toBe("CLOSE_CHECKLIST_INCOMPLETE");
    const item = refused.body.details.incomplete.find((c: any) => c.id === 11);
    expect(item.notes).toEqual([
      { text: STALE, copy: { key: "monthEnd.controls.fxStale", params: {} } },
    ]);

    const locked = await t.as.post(url, {
      ...body,
      overrideChecklist: true,
      reason: "Preparer will rerun the revaluation after the lock",
    });
    expect(locked.status, locked.text).toBe(200);
    const [saved] = await sql<{ checklist_snapshot: Array<Record<string, any>> }>(
      "SELECT checklist_snapshot FROM month_end_close WHERE id = $1 AND company_id = $2",
      [locked.body.id, t.company.id]
    );
    const snap = saved.checklist_snapshot.find((c) => c.id === 11)!;
    expect(snap.notes).toEqual([
      { text: STALE, copy: { key: "monthEnd.controls.fxStale", params: {} } },
    ]);
    // A soft lock still allows undo and re-run (with a reason), so the step still flags.
    expectStaleNote(await step11(t));
  });

  it("a hard lock skips the stale check (undo and re-run cannot be done there)", async () => {
    const t = await tenant("StaleHardLock");
    await staleOctober(t);
    const url = `/api/companies/${t.company.id}/month-end/lock-period`;
    const locked = await t.as.post(url, {
      periodEnd: "2026-10-31",
      lockType: "hard",
      lockScope: "through",
      overrideChecklist: true,
      reason: "Closing with a known revaluation difference",
    });
    expect(locked.status, locked.text).toBe(200);
    const item = await step11(t);
    expect(item.notes).toBeUndefined();
    expect(item.ties.find((x: any) => x.key === "receivables").fxRevaluationStale).toBe(false);
  });

  it("T-2018: stale with the next month hard-locked shows the next-period-locked note, not the undo note", async () => {
    const t = await tenant("StaleNextLocked");
    await staleOctober(t);
    // November alone is hard-locked ("month" scope), so October stays open but the revaluation's
    // reversal date (1 Nov) cannot be written or undone.
    const locked = await t.as.post(`/api/companies/${t.company.id}/month-end/lock-period`, {
      periodEnd: "2026-11-30",
      lockType: "hard",
      lockScope: "month",
      overrideChecklist: true,
      reason: "Closing November with a known revaluation difference",
    });
    expect(locked.status, locked.text).toBe(200);
    const entriesBefore = await journalCount(t);
    const item = await step11(t);
    expect(item.status).toBe("incomplete");
    expect(item.notes).toEqual([
      {
        text: "FX revaluation is out of date, but the next period is locked: unlock it before undoing and re-running the revaluation",
        copy: { key: "monthEnd.controls.fxStaleNextLocked", params: {} },
      },
    ]);
    // The true difference is still reported.
    const ar = item.ties.find((x: any) => x.key === "receivables");
    expect(ar.fxRevaluationStale).toBe(true);
    expect(ar.fxRevaluationNextPeriodLocked).toBe(true);
    // The undo really is refused, which is why the note differs.
    const undo = await t.as.post(
      `/api/companies/${t.company.id}/fx-revaluations/${lastRevaluationId}/undo`,
      {}
    );
    expect(undo.status).toBeGreaterThanOrEqual(400);
    expect(await journalCount(t)).toBe(entriesBefore);
  });

  it("undoing a stale revaluation clears the flag, step 10 asks for a re-run, and the re-run passes", async () => {
    const t = await tenant("UndoRerun");
    const cid = t.company.id;
    const invoiceId = await revaluedUsdInvoice(t);
    const bank = await accountByCode(t, "1020");
    // A part payment (400 of 1000 USD) back-dated before the revaluation: stale, 600 USD still open.
    const part = await t.as.post(`/api/companies/${cid}/invoices/${invoiceId}/payments`, {
      amount: 400,
      date: "2026-10-15",
      paymentAccountId: bank.id,
    });
    expect(part.status, part.text).toBe(201);
    expectStaleNote(await step11(t));

    const undo = await t.as.post(
      `/api/companies/${cid}/fx-revaluations/${lastRevaluationId}/undo`,
      {}
    );
    expect(undo.status, undo.text).toBeLessThan(300);
    const afterUndo = await step11(t);
    expect(afterUndo.notes).toBeUndefined();
    expect(afterUndo.ties.find((x: any) => x.key === "receivables").fxRevaluationStale).toBe(false);
    const checklist = await t.as.get(`/api/companies/${cid}/month-end/checklist?period=2026-10`);
    const step10 = (checklist.body.checklist as Array<Record<string, any>>).find(
      (c) => c.key === "fx_revaluation"
    )!;
    expect(step10.status, step10.details).toBe("incomplete");

    const rerun = await t.as.post(`/api/companies/${cid}/exchange-rates/revalue`, {
      asOf: "2026-10-31",
    });
    expect(rerun.status, rerun.text).toBe(201);
    const again = await t.as.get(`/api/companies/${cid}/month-end/checklist?period=2026-10`);
    const step10Again = (again.body.checklist as Array<Record<string, any>>).find(
      (c) => c.key === "fx_revaluation"
    )!;
    expect(step10Again.status, step10Again.details).toBe("complete");
    const done = await step11(t);
    expect(done.status, done.details).toBe("complete");
    expect(done.notes).toBeUndefined();
  });
});
