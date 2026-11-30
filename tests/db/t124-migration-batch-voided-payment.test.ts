/**
 * T-124: a batch's own receipt that was voided afterwards (T-122: row kept plus a negative
 * 'payment_reversal' row) must not count as foreign activity when the batch is reversed, and the
 * sign-off tie-out must not count a voided own receipt on either side.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { dubaiToday } from "../helpers/dates";

const h = useHarness();

const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const mig = (t: Tenant) => `${base(t)}/migrations`;
const addDays = (iso: string, days: number) => {
  const d = new Date(`${iso}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
const CUT_OVER = addDays(dubaiToday(), -120);
const INVOICE_DATE = addDays(CUT_OVER, -60);

async function bankGl(t: Tenant): Promise<{ code: string; id: string }> {
  const b = await t.as.post(`${base(t)}/bank-accounts`, {
    nameEn: "ENBD",
    bankName: "Emirates NBD",
    currency: "AED",
  });
  expect(b.status, b.text).toBeLessThan(300);
  const rows = await h.sql<{ code: string }>(`SELECT code FROM accounts WHERE id = $1`, [
    b.body.glAccountId,
  ]);
  return { code: rows[0].code, id: b.body.glAccountId };
}

const files = (bankCode: string, payments: string[]) => ({
  tb: [
    "account_code,account_name,debit,credit",
    `${bankCode},Bank,"20,000.00",`,
    "1040,Accounts Receivable,1500.00,",
    "3010,Capital,,21500.00",
  ].join("\n"),
  invoices: [
    "invoice_number,customer_name,invoice_date,due_date,total,amount_outstanding",
    `INV-1001,Gulf Retail LLC,${INVOICE_DATE},${addDays(INVOICE_DATE, 30)},1000.00,1000.00`,
    `INV-1002,New Customer FZE,${INVOICE_DATE},${addDays(INVOICE_DATE, 30)},700.00,500.00`,
  ].join("\n"),
  payments: ["invoice_number,payment_date,amount,payment_account_code,reference", ...payments].join(
    "\n"
  ),
  controls: {
    tbDebit: "21500.00",
    tbCredit: "21500.00",
    ar: "1500.00",
    signedBy: "Sara Ali, owner",
    signedOn: CUT_OVER,
    evidenceRef: "Signed trial balance, 2 pages",
  },
});

async function postedBatch(t: Tenant, payments: string[]) {
  const bank = await bankGl(t);
  const f = files(bank.code, payments);
  await t.as.post(`${base(t)}/customer-contacts`, { name: "Gulf Retail LLC" });
  const b = await t.as.post(mig(t), {
    scope: "balances_ar_ap",
    sourceName: "generic",
    cutOverDate: CUT_OVER,
    estimatedHours: 4,
    implementationOwnerUserId: t.user.id,
  });
  expect(b.status, b.text).toBe(201);
  const id = b.body.id as string;
  for (const [type, csv] of [
    ["trial_balance", f.tb],
    ["open_invoices", f.invoices],
    ["invoice_payments", f.payments],
  ] as const) {
    const r = await t.as.put(`${mig(t)}/${id}/files/${type}`, { csv });
    expect(r.status, r.text).toBe(200);
  }
  const rows = await t.as.get(`${mig(t)}/${id}/rows?status=unresolved`);
  for (const row of rows.body as Array<{ id: string; allowedResolutions: string[] }>) {
    if (!row.allowedResolutions.includes("create_party")) continue;
    const r = await t.as.post(`${mig(t)}/${id}/rows/${row.id}/resolve`, { action: "create_party" });
    expect(r.status, r.text).toBe(200);
  }
  expect((await t.as.put(`${mig(t)}/${id}/controls`, f.controls)).status).toBe(200);
  expect((await t.as.post(`${mig(t)}/${id}/validate`)).status).toBe(200);
  expect((await t.as.post(`${mig(t)}/${id}/draft`)).status).toBe(200);
  expect((await t.as.post(`${mig(t)}/${id}/approve`)).status).toBe(200);
  const posted = await t.as.post(`${mig(t)}/${id}/post`);
  expect(posted.status, posted.text).toBe(200);
  return id;
}

async function voidOwnPayment(t: Tenant, reference: string, date?: string) {
  const [p] = await h.sql<{ id: string }>(
    `SELECT id FROM invoice_payments WHERE company_id = $1 AND reference = $2`,
    [t.company.id, reference]
  );
  const { reverseInvoicePayment } = await import("../../server/services/invoice-payment.service");
  const out = await reverseInvoicePayment({
    companyId: t.company.id,
    paymentId: p.id,
    actorId: t.user.id,
    reason: "Entered twice",
    ...(date ? { date } : {}),
  });
  expect(out.reversed).toBe(true);
  return p.id;
}

describe("T-124 migration batch with a voided own payment", () => {
  it("the batch can still be reversed when its own payment was voided with a kept row", async () => {
    const t = await h.createTenant({ name: "T124Reverse" });
    const id = await postedBatch(t, [`INV-1001,${addDays(CUT_OVER, 30)},400.00,,TRF-88`]);
    const paymentId = await voidOwnPayment(t, "TRF-88", addDays(CUT_OVER, 40));
    const kept = await h.sql<{ method: string }>(
      `SELECT method FROM invoice_payments WHERE company_id = $1 ORDER BY method`,
      [t.company.id]
    );
    expect(kept.map((r) => r.method)).toContain("payment_reversal");
    expect(paymentId).toBeTruthy();
    const rev = await t.as.post(`${mig(t)}/${id}/reverse`, { reason: "Wrong cut-over" });
    expect(rev.status, rev.text).toBe(200);
  }, 600_000);

  it("sign-off: a voided own payment (kept row, reversal on or before the last payment) does not fail the tie-out", async () => {
    const t = await h.createTenant({ name: "T124TieKept" });
    const id = await postedBatch(t, [
      `INV-1001,${addDays(CUT_OVER, 30)},400.00,,TRF-88`,
      `INV-1001,${addDays(CUT_OVER, 60)},100.00,,TRF-99`,
    ]);
    await voidOwnPayment(t, "TRF-88", addDays(CUT_OVER, 40));
    const done = await t.as.post(`${mig(t)}/${id}/complete`, { actualHours: 3, waitHours: 1 });
    expect(done.status, done.text).toBe(200);
    expect(done.body.tieOut.ok, JSON.stringify(done.body.tieOut)).toBe(true);
  }, 600_000);

  it("sign-off: an own payment voided on its own day (row deleted) does not fail the tie-out", async () => {
    const t = await h.createTenant({ name: "T124TieDeleted" });
    const id = await postedBatch(t, [`INV-1001,${addDays(CUT_OVER, 30)},400.00,,TRF-88`]);
    await voidOwnPayment(t, "TRF-88");
    const done = await t.as.post(`${mig(t)}/${id}/complete`, { actualHours: 3, waitHours: 1 });
    expect(done.status, done.text).toBe(200);
    expect(done.body.tieOut.ok, JSON.stringify(done.body.tieOut)).toBe(true);
  }, 600_000);
});
