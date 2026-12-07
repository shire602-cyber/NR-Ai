/**
 * T-625: the payment-account repair reverses and re-records in one ledger transaction. When the
 * second step fails, the reversal rolls back: the original payment and its journal stay intact
 * and the outcome is "failed" (never "skipped" with the payment already reversed).
 */
import { describe, expect, it } from "vitest";
import { accountByCode, ledgerTotals, useHarness, type Tenant } from "./harness";

const h = useHarness();
const TRN = "100000000000003";
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function bankAccount(t: Tenant) {
  const r = await t.as.post(`${base(t)}/bank-accounts`, {
    nameEn: "Emirates NBD",
    bankName: "Emirates NBD",
  });
  expect(r.status, r.text).toBe(201);
  return r.body as { id: string; glAccountId: string };
}

async function paymentState(t: Tenant, table: "bill_payments" | "invoice_payments") {
  const rows = await h.sql<{ n: string }>(`SELECT count(*)::text AS n FROM ${table}`);
  const je = await h.sql<{ source: string; status: string; n: string }>(
    `SELECT source, status, count(*)::text AS n FROM journal_entries
      WHERE company_id = $1 GROUP BY source, status ORDER BY source, status`,
    [t.company.id]
  );
  return { payments: rows[0].n, je };
}

describe("[T-625] payment repair is all-or-nothing", () => {
  it("a bill: a failing re-record rolls the reversal back and reports failed", async () => {
    const t = await h.createTenant({ name: "T625Bill" });
    const b = await t.as.post(`${base(t)}/bills`, {
      vendor_name: "Emirates Office Supplies",
      vendor_trn: TRN,
      bill_number: "EOS-625",
      bill_date: "2026-11-10",
      due_date: "2026-12-10",
      line_items: [{ description: "Stationery", quantity: 1, unit_price: 1000, vat_rate: 5 }],
    });
    expect(b.status, b.text).toBe(200);
    const a = await t.as.post(`/api/bills/${b.body.id}/approve`, {});
    expect(a.status, a.text).toBe(200);
    const generic = await accountByCode(t, "1020");
    const pay = await t.as.post(`/api/bills/${b.body.id}/payments`, {
      payment_date: "2026-11-12",
      amount: 1050,
      payment_account_id: generic.id,
    });
    expect(pay.status, pay.text).toBeLessThan(300);
    await bankAccount(t);

    const { findMispostedPayments, repairMispostedPayments } =
      await import("../../server/services/payment-account-repair.service");
    const found = await findMispostedPayments(t.company.id);
    expect(found).toHaveLength(1);
    const before = await paymentState(t, "bill_payments");
    const totalsBefore = await ledgerTotals(t.company.id);

    // Force the second step to fail: an equity account is not a cash or bank account.
    const equity = await accountByCode(t, "3010");
    const outcomes = await repairMispostedPayments([{ ...found[0], targetAccountId: equity.id }], {
      actorId: t.user.id,
    });
    expect(outcomes).toEqual([expect.objectContaining({ status: "failed" })]);
    expect(outcomes[0].detail).toBeTruthy();

    expect(await paymentState(t, "bill_payments")).toEqual(before);
    expect(await ledgerTotals(t.company.id)).toEqual(totalsBefore);
    const after = await findMispostedPayments(t.company.id);
    expect(after).toHaveLength(1);
    expect(after[0].paymentId).toBe(found[0].paymentId);
    const st = await h.sql<{ status: string }>(`SELECT status FROM vendor_bills WHERE id = $1`, [
      b.body.id,
    ]);
    expect(st[0].status).toBe("paid");
  });

  it("an invoice: a failing re-record rolls the reversal back and reports failed", async () => {
    const t = await h.createTenant({ name: "T625Inv" });
    const inv = await t.as.post(`${base(t)}/invoices`, {
      customerName: "Gulf Retail LLC",
      date: "2026-11-10",
      lines: [{ description: "Consulting", quantity: 1, unitPrice: 1000, vatRate: 5 }],
    });
    expect(inv.status, inv.text).toBe(200);
    const s = await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" });
    expect(s.status, s.text).toBeLessThan(300);
    const generic = await accountByCode(t, "1020");
    const pay = await t.as.post(`${base(t)}/invoices/${inv.body.id}/payments`, {
      amount: 1050,
      date: "2026-11-12",
      paymentAccountId: generic.id,
    });
    expect(pay.status, pay.text).toBeLessThan(300);
    await bankAccount(t);

    const { findMispostedPayments, repairMispostedPayments } =
      await import("../../server/services/payment-account-repair.service");
    const found = await findMispostedPayments(t.company.id);
    expect(found).toHaveLength(1);
    const before = await paymentState(t, "invoice_payments");
    const totalsBefore = await ledgerTotals(t.company.id);

    const equity = await accountByCode(t, "3010");
    const outcomes = await repairMispostedPayments([{ ...found[0], targetAccountId: equity.id }], {
      actorId: t.user.id,
    });
    expect(outcomes).toEqual([expect.objectContaining({ status: "failed" })]);

    expect(await paymentState(t, "invoice_payments")).toEqual(before);
    expect(await ledgerTotals(t.company.id)).toEqual(totalsBefore);
    const after = await findMispostedPayments(t.company.id);
    expect(after).toHaveLength(1);
    expect(after[0].paymentId).toBe(found[0].paymentId);
  });
});
