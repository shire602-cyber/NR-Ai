/**
 * T-1073 item 1: a supplier debit note on a stocked bill line returns only the quantity the user
 * names, and never more than the bill billed less what earlier (live) notes already returned.
 * Before: the quantity was not checked at all against the bill.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";
import { dubaiToday } from "../helpers/dates";

const h = useHarness();
const today = () => dubaiToday();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function product(t: Tenant) {
  const r = await t.as.post(`${base(t)}/products`, {
    name: `Widget ${Math.random().toString(36).slice(2, 7)}`,
    unitPrice: 100,
    costPrice: 0,
  });
  expect(r.status, r.text).toBe(200);
  return r.body as { id: string };
}

async function bal(t: Tenant, code: string): Promise<number> {
  const rows = await h.sql<{ n: string }>(
    `SELECT COALESCE(SUM(ROUND(jl.debit*100) - ROUND(jl.credit*100)), 0)::bigint AS n
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND a.code = $2`,
    [t.company.id, code]
  );
  return Number(rows[0].n);
}

async function stock(id: string) {
  const r = await h.sql<{ current_stock: number; stock_value: string }>(
    `SELECT current_stock, stock_value FROM products WHERE id = $1`,
    [id]
  );
  return { qty: Number(r[0].current_stock), value: Number(r[0].stock_value) };
}

async function stockedBill(t: Tenant, productId: string, quantity: number) {
  const b = await t.as.post(`${base(t)}/bills`, {
    vendor_name: "Stock Supplier LLC",
    vendor_trn: "100000000000003",
    bill_number: `B-${Math.random().toString(36).slice(2, 8)}`,
    bill_date: today(),
    line_items: [
      { description: "Widgets", quantity, unit_price: 100, vat_rate: 5, product_id: productId },
    ],
  });
  expect(b.status, b.text).toBe(200);
  const a = await t.as.post(`/api/bills/${b.body.id}/approve`, {});
  expect(a.status, a.text).toBe(200);
  return a.body as { id: string };
}

const note = (t: Tenant, billId: string, productId: string, quantity: number, amount: number) =>
  t.as.post(`${base(t)}/debit-notes`, {
    bill_id: billId,
    note_date: today(),
    reason: "Returned",
    lines: [{ description: "Widgets", amount, vat_rate: 5, product_id: productId, quantity }],
  });

describe("T-1073 debit note quantity on a stocked bill", () => {
  it("returns exactly the quantity named: 2 of 10 leaves 8 in stock and 1070 at 800", async () => {
    const t = await h.createTenant();
    const p = await product(t);
    const bill = await stockedBill(t, p.id, 10);
    const dn = await note(t, bill.id, p.id, 2, 200);
    expect(dn.status, dn.text).toBe(201);
    expect(await stock(p.id)).toEqual({ qty: 8, value: 800 });
    expect(await bal(t, "1070")).toBe(80_000);
    // No false cost: the 2 returned units left at cost 200, credit 200, so COGS (5000) is untouched.
    expect(await bal(t, "5000")).toBe(0);
  });

  it("refuses a note returning more than was billed, counting earlier live notes; a void frees the quantity", async () => {
    const t = await h.createTenant();
    const p = await product(t);
    const bill = await stockedBill(t, p.id, 10);
    // Extra stock on hand so only the billed-quantity rule can stop a second return.
    const mv = await t.as.post(`/api/products/${p.id}/movements`, {
      type: "purchase",
      quantity: 10,
      unitCost: 100,
      counterAccountId: (await accountByCode(t, "1020")).id,
    });
    expect(mv.status, mv.text).toBe(200);
    const first = await note(t, bill.id, p.id, 8, 800);
    expect(first.status, first.text).toBe(201);
    const over = await note(t, bill.id, p.id, 3, 30);
    expect(over.status, over.text).toBe(409);
    expect(over.body.code).toBe("DEBIT_NOTE_QUANTITY_EXCEEDS_BILLED");
    expect(over.body.message).toMatch(/2/);
    expect((await stock(p.id)).qty).toBe(12);
    const ok = await note(t, bill.id, p.id, 2, 200);
    expect(ok.status, ok.text).toBe(201);
    const v = await t.as.post(`${base(t)}/debit-notes/${first.body.id}/void`, {
      reason: "Mistake",
    });
    expect(v.status, v.text).toBe(200);
    const again = await note(t, bill.id, p.id, 8, 800);
    expect(again.status, again.text).toBe(201);
  });

  it("a service line is not capped or rounded: 0.5 and 2.5 hours can be credited", async () => {
    const t = await h.createTenant();
    const svc = await t.as.post(`${base(t)}/products`, {
      name: "Consulting",
      productType: "service",
      unitPrice: 100,
      costPrice: 0,
    });
    expect(svc.status, svc.text).toBe(200);
    const office = await accountByCode(t, "5010");
    const b = await t.as.post(`${base(t)}/bills`, {
      vendor_name: "Advisers LLC",
      vendor_trn: "100000000000003",
      bill_number: "SVC-1",
      bill_date: today(),
      line_items: [
        {
          description: "Hours",
          quantity: 2.5,
          unit_price: 100,
          vat_rate: 5,
          product_id: svc.body.id,
          account_id: office.id,
        },
      ],
    });
    expect(b.status, b.text).toBe(200);
    expect((await t.as.post(`/api/bills/${b.body.id}/approve`, {})).status).toBe(200);
    const half = await note(t, b.body.id, svc.body.id, 0.5, 50);
    expect(half.status, half.text).toBe(201);
    const rest = await note(t, b.body.id, svc.body.id, 2.5, 200);
    expect(rest.status, rest.text).toBe(201);
  });

  it("price reduction only: no product sent, stock unchanged, credit goes to the account chosen", async () => {
    const t = await h.createTenant();
    const p = await product(t);
    const bill = await stockedBill(t, p.id, 10);
    const cogs = await accountByCode(t, "5000");
    const dn = await t.as.post(`${base(t)}/debit-notes`, {
      bill_id: bill.id,
      note_date: today(),
      reason: "Price reduction",
      lines: [{ description: "Widgets", amount: 200, vat_rate: 5, account_id: cogs.id }],
    });
    expect(dn.status, dn.text).toBe(201);
    expect(await stock(p.id)).toEqual({ qty: 10, value: 1000 });
    expect(await bal(t, "1070")).toBe(100_000);
    expect(await bal(t, "5000")).toBe(-20_000);
  });

  it("a product with no cost of sales account of its own shows the stock engine's default (5005)", async () => {
    const t = await h.createTenant();
    const p = await product(t);
    const bill = await stockedBill(t, p.id, 2);
    const got = await t.as.get(`/api/bills/${bill.id}`);
    expect(got.status, got.text).toBe(200);
    const cogs = await accountByCode(t, "5005");
    expect(got.body.line_items[0].stock_item).toBe(true);
    expect(got.body.line_items[0].product_cogs_account_id).toBe(cogs.id);
  });
});
