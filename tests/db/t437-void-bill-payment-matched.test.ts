/**
 * T-437: voiding a bill payment that is matched to a bank statement line is refused with
 * 409 PAYMENT_BANK_MATCHED (the payment and its journal stay untouched); an unmatched payment
 * still voids, and after the bank line is unmatched the payment is already reversed.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function newBill(t: Tenant, unitPrice: number, vatRate: number, vendor: string) {
  const created = await t.as.post(`${base(t)}/bills`, {
    vendor_name: vendor,
    vendor_trn: "100000000000003",
    bill_number: `B-${randomUUID().slice(0, 6)}`,
    bill_date: "2026-10-01",
    due_date: "2026-10-31",
    line_items: [{ description: "Hosting", quantity: 1, unit_price: unitPrice, vat_rate: vatRate }],
  });
  expect(created.status, created.text).toBe(200);
  const billId = created.body.id as string;
  const appr = await t.as.post(`/api/bills/${billId}/approve`, {});
  expect(appr.status, appr.text).toBe(200);
  return billId;
}

async function setup() {
  const t = await h.createTenant({ name: "T437" });
  const co = await t.as.patch(base(t), {
    trnVatNumber: "100123456700003",
    vatRegistered: true,
    emirate: "dubai",
  });
  expect(co.status, co.text).toBe(200);
  const bank = await t.as.post(`${base(t)}/bank-accounts`, {
    nameEn: "Main current",
    bankName: "Emirates NBD",
    currency: "AED",
  });
  expect(bank.status, bank.text).toBe(201);
  const billId = await newBill(t, 1000, 5, "Acme Hosting LLC");
  return {
    t,
    bankId: bank.body.id as string,
    billId,
    glAccountId: bank.body.glAccountId as string,
  };
}

async function matchLine(t: Tenant, bankId: string, billId: string) {
  const imp = await t.as.post(`${base(t)}/bank-statements/import`, {
    bankAccountId: bankId,
    csvContent: "Date,Description,Debit,Credit\n2026-10-18,VENDOR PAY ACME,1050.00,",
    acknowledgeAmbiguity: true,
  });
  expect(imp.status, imp.text).toBe(201);
  const list = await t.as.get(`${base(t)}/bank-statements/transactions?bankAccountId=${bankId}`);
  const lineId = list.body[0].id as string;
  const m = await t.as.post(`${base(t)}/bank-statements/${lineId}/match`, {
    matchedType: "bill",
    matchedId: billId,
  });
  expect(m.status, m.text).toBe(201);
  const [pay] = await h.sql<{ id: string }>(
    `SELECT id FROM bill_payments WHERE bill_id = $1 AND kind <> 'reversal'`,
    [billId]
  );
  return { lineId, paymentId: pay.id };
}

async function snapshot(billId: string, paymentId: string) {
  const pays = await h.sql<{ status: string; kind: string }>(
    `SELECT status, kind FROM bill_payments WHERE bill_id = $1 ORDER BY created_at`,
    [billId]
  );
  const [je] = await h.sql<{ n: string }>(
    `SELECT count(*)::text AS n FROM journal_entries WHERE source_id = $1`,
    [paymentId]
  );
  const [bill] = await h.sql<{ status: string }>(`SELECT status FROM vendor_bills WHERE id = $1`, [
    billId,
  ]);
  return { pays, entries: je.n, bill: bill.status };
}

describe("T-437 voidBillPayment refuses a bank-matched payment", () => {
  it("returns 409 PAYMENT_BANK_MATCHED and changes nothing while matched; unmatch still works", async () => {
    const { t, bankId, billId } = await setup();
    const { lineId, paymentId } = await matchLine(t, bankId, billId);
    const before = await snapshot(billId, paymentId);
    expect(before.bill).toBe("paid");

    const v = await t.as.post(`/api/bills/${billId}/payments/${paymentId}/void`, {});
    expect(v.status, v.text).toBe(409);
    expect(JSON.stringify(v.body)).toContain("PAYMENT_BANK_MATCHED");
    expect(await snapshot(billId, paymentId)).toEqual(before);

    const un = await t.as.delete(`${base(t)}/bank-statements/${lineId}/match`);
    expect(un.status, un.text).toBe(200);
    expect(un.body.reversedPayments).toEqual([paymentId]);
    const after = await snapshot(billId, paymentId);
    expect(after.pays.map((p) => [p.kind, p.status])).toEqual([
      ["payment", "voided"],
      ["reversal", "active"],
    ]);
    expect(after.bill).toBe("approved");

    // Already reversed by the unmatch: a second void is the ordinary already-voided 409.
    const again = await t.as.post(`/api/bills/${billId}/payments/${paymentId}/void`, {});
    expect(again.status, again.text).toBe(409);
    expect(JSON.stringify(again.body)).toContain("PAYMENT_ALREADY_VOIDED");
  });

  it("an unmatched payment still voids", async () => {
    const { t, glAccountId } = await setup();
    const bill2 = await newBill(t, 500, 0, "Plain Vendor LLC");
    const p = await t.as.post(`/api/bills/${bill2}/payments`, {
      payment_date: "2026-10-20",
      amount: 500,
      payment_account_id: glAccountId,
    });
    expect(p.status, p.text).toBeLessThan(300);
    const [row] = await h.sql<{ id: string }>(
      `SELECT id FROM bill_payments WHERE bill_id = $1 AND kind <> 'reversal'`,
      [bill2]
    );
    const v = await t.as.post(`/api/bills/${bill2}/payments/${row.id}/void`, {});
    expect(v.status, v.text).toBe(200);
    expect(v.body.bill_status).toBe("approved");
  });

  it("refuses when the match is a legacy row with payment_id NULL and only the journal link", async () => {
    const { t, bankId, billId } = await setup();
    const { lineId, paymentId } = await matchLine(t, bankId, billId);
    await h.sql(
      `UPDATE bank_transaction_matches SET payment_id = NULL WHERE bank_transaction_id = $1`,
      [lineId]
    );
    const before = await snapshot(billId, paymentId);
    const v = await t.as.post(`/api/bills/${billId}/payments/${paymentId}/void`, {});
    expect(v.status, v.text).toBe(409);
    expect(JSON.stringify(v.body)).toContain("PAYMENT_BANK_MATCHED");
    expect(await snapshot(billId, paymentId)).toEqual(before);
  });

  it("refuses when the payment journal is matched as a journal target; void works after unmatch", async () => {
    const { t, bankId, glAccountId } = await setup();
    const billId = await newBill(t, 1050, 0, "Journal Match LLC");
    const p = await t.as.post(`/api/bills/${billId}/payments`, {
      payment_date: "2026-10-18",
      amount: 1050,
      payment_account_id: glAccountId,
    });
    expect(p.status, p.text).toBeLessThan(300);
    const [pay] = await h.sql<{ id: string }>(
      `SELECT id FROM bill_payments WHERE bill_id = $1 AND kind <> 'reversal'`,
      [billId]
    );
    const [je] = await h.sql<{ id: string }>(
      `SELECT id FROM journal_entries WHERE company_id = $1 AND source = 'bill_payment' AND source_id = $2`,
      [t.company.id, pay.id]
    );
    const imp = await t.as.post(`${base(t)}/bank-statements/import`, {
      bankAccountId: bankId,
      csvContent: "Date,Description,Debit,Credit\n2026-10-18,MANUAL PAYMENT,1050.00,",
      acknowledgeAmbiguity: true,
    });
    expect(imp.status, imp.text).toBe(201);
    const list = await t.as.get(`${base(t)}/bank-statements/transactions?bankAccountId=${bankId}`);
    const lineId = list.body[0].id as string;
    const m = await t.as.post(`${base(t)}/bank-statements/${lineId}/match`, {
      matchedType: "journal",
      matchedId: je.id,
    });
    expect(m.status, m.text).toBe(201);

    const before = await snapshot(billId, pay.id);
    const v = await t.as.post(`/api/bills/${billId}/payments/${pay.id}/void`, {});
    expect(v.status, v.text).toBe(409);
    expect(JSON.stringify(v.body)).toContain("PAYMENT_BANK_MATCHED");
    expect(await snapshot(billId, pay.id)).toEqual(before);

    const un = await t.as.delete(`${base(t)}/bank-statements/${lineId}/match`);
    expect(un.status, un.text).toBe(200);
    const ok = await t.as.post(`/api/bills/${billId}/payments/${pay.id}/void`, {});
    expect(ok.status, ok.text).toBe(200);
  });
});
