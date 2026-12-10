/**
 * T-1073 item 3: turning a receipt into a bill locks the receipt. Two clicks make one bill, a
 * receipt with a live bill cannot also be posted, and what the bill carries over from the receipt
 * (split lines, mixed VAT, foreign currency rate) matches the receipt.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function receipt(
  t: Tenant,
  over: { amount?: number; vat?: number; currency?: string; lines?: unknown[] } = {}
) {
  const expense = await accountByCode(t, "5010");
  const rows = await h.sql<{ id: string }>(
    `INSERT INTO receipts (company_id, merchant, date, amount, vat_amount, currency, account_id, lines, uploaded_by)
     VALUES ($1, 'Stationery LLC', '2026-01-12', $2, $3, $4, $5, $6::jsonb, $7) RETURNING id`,
    [
      t.company.id,
      over.amount ?? 100,
      over.vat ?? 5,
      over.currency ?? "AED",
      expense.id,
      over.lines ? JSON.stringify(over.lines) : null,
      t.user.id,
    ]
  );
  return rows[0].id;
}

const fromReceipt = (t: Tenant, id: string) =>
  t.as.post(`${base(t)}/bills/from-receipt`, { receipt_id: id });

describe("T-1073 receipt to bill", () => {
  it("two clicks at once make one bill", async () => {
    const t = await h.createTenant();
    const id = await receipt(t);
    const [a, b] = await Promise.all([fromReceipt(t, id), fromReceipt(t, id)]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    const bills = await h.sql(
      `SELECT 1 FROM vendor_bills WHERE company_id = $1 AND origin = 'receipt' AND origin_ref = $2`,
      [t.company.id, id]
    );
    expect(bills).toHaveLength(1);
  });

  it("a receipt with a live bill cannot be posted; a voided bill frees it", async () => {
    const t = await h.createTenant();
    const id = await receipt(t);
    const created = await fromReceipt(t, id);
    expect(created.status, created.text).toBe(201);
    const pay = await accountByCode(t, "1020");
    const post = await t.as.post(`/api/receipts/${id}/post`, { paymentAccountId: pay.id });
    expect(post.status, post.text).toBe(409);
    expect(post.body.code).toBe("RECEIPT_HAS_BILL");
    expect(
      await h.sql(`SELECT 1 FROM journal_entries WHERE company_id = $1 AND source = 'receipt'`, [
        t.company.id,
      ])
    ).toHaveLength(0);
    // The draft is deleted: the receipt can be posted again.
    await h.sql(`UPDATE vendor_bills SET status = 'void' WHERE id = $1`, [created.body.id]);
    const again = await t.as.post(`/api/receipts/${id}/post`, { paymentAccountId: pay.id });
    expect(again.status, again.text).toBe(200);
  });

  it("split lines and mixed VAT carry over: 5 VAT on a 100 + 100 receipt stays 5, not 10", async () => {
    const t = await h.createTenant();
    const a = await accountByCode(t, "5010");
    const b = await accountByCode(t, "5000");
    const id = await receipt(t, {
      amount: 200,
      vat: 5,
      lines: [
        { accountId: a.id, amount: 100, vatAmount: 5, description: "Paper" },
        { accountId: b.id, amount: 100, vatAmount: 0, description: "Stamps" },
      ],
    });
    const r = await fromReceipt(t, id);
    expect(r.status, r.text).toBe(201);
    expect(r.body.vat_amount).toBe("5.00");
    expect(r.body.total_amount).toBe("205.00");
    expect(r.body.line_items).toHaveLength(2);
    expect(r.body.line_items.map((l: { account_id: string }) => l.account_id).sort()).toEqual(
      [a.id, b.id].sort()
    );
  });

  it("a single-line receipt whose VAT is not 5% is refused, not booked at 5%", async () => {
    const t = await h.createTenant();
    const id = await receipt(t, { amount: 200, vat: 5 });
    const r = await fromReceipt(t, id);
    expect(r.status, r.text).toBe(422);
    expect(r.body.code).toBe("RECEIPT_VAT_NOT_REPRESENTABLE");
    expect(
      await h.sql(`SELECT 1 FROM vendor_bills WHERE company_id = $1 AND origin = 'receipt'`, [
        t.company.id,
      ])
    ).toHaveLength(0);
  });

  it("a USD receipt does not carry the unposted default rate of 1 onto the bill", async () => {
    const t = await h.createTenant();
    const id = await receipt(t, { currency: "USD" });
    const r = await fromReceipt(t, id);
    expect(r.status, r.text).toBe(201);
    expect(Number(r.body.exchange_rate)).toBeCloseTo(3.6725, 3);
  });

  it("a rejected bill does not free the receipt (it can be resubmitted); only a void bill does", async () => {
    const t = await h.createTenant();
    const id = await receipt(t);
    const created = await fromReceipt(t, id);
    expect(created.status, created.text).toBe(201);
    const pay = await accountByCode(t, "1020");
    const post = () => t.as.post(`/api/receipts/${id}/post`, { paymentAccountId: pay.id });
    expect((await t.as.post(`/api/bills/${created.body.id}/submit`, {})).status).toBe(200);
    expect(
      (await t.as.post(`/api/bills/${created.body.id}/reject`, { reason: "Check" })).status
    ).toBe(200);
    const refused = await post();
    expect(refused.status, refused.text).toBe(409);
    expect(refused.body.code).toBe("RECEIPT_HAS_BILL");
    expect((await t.as.post(`/api/bills/${created.body.id}/submit`, {})).status).toBe(200);
    expect((await t.as.post(`/api/bills/${created.body.id}/approve`, {})).status).toBe(200);
    expect((await post()).status).toBe(409);
    // Exactly one live purchase: the bill's.
    const entries = await h.sql(
      `SELECT source FROM journal_entries WHERE company_id = $1 AND source IN ('receipt','bill') AND status = 'posted'`,
      [t.company.id]
    );
    expect(entries.map((e: { source: string }) => e.source)).toEqual(["bill"]);
  });

  it("posting the receipt and billing it at once never books both", async () => {
    const t = await h.createTenant();
    const id = await receipt(t);
    const pay = await accountByCode(t, "1020");
    const [a, b] = await Promise.all([
      fromReceipt(t, id),
      t.as.post(`/api/receipts/${id}/post`, { paymentAccountId: pay.id }),
    ]);
    expect([a.status, b.status].filter((s) => s < 300)).toHaveLength(1);
    const bills = await h.sql(
      `SELECT 1 FROM vendor_bills WHERE company_id = $1 AND origin = 'receipt'`,
      [t.company.id]
    );
    const posted = await h.sql(`SELECT posted FROM receipts WHERE id = $1`, [id]);
    expect(bills.length + (posted[0].posted ? 1 : 0)).toBe(1);
  });

  it("split lines that do not add up to the receipt are a clear 422", async () => {
    const t = await h.createTenant();
    const a = await accountByCode(t, "5010");
    const id = await receipt(t, {
      amount: 200,
      vat: 5,
      lines: [{ accountId: a.id, amount: 150, vatAmount: 5 }],
    });
    const r = await fromReceipt(t, id);
    expect(r.status, r.text).toBe(422);
    expect(r.body.code).toBe("RECEIPT_LINES_MISMATCH");
  });
});
