/**
 * T-454: a supplier debit note's credit is split across a bill's assets by largest remainder, so
 * the parts sum exactly to the GL credit (no per-asset rounding drift) and the register ties.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function billWithAssets(name: string, n: number) {
  const t = await h.createTenant({ name, planId: "professional" });
  const office = await accountByCode(t, "1210");
  const b = await t.as.post(`${base(t)}/bills`, {
    vendor_name: "Office Supplies LLC",
    vendor_trn: "100000000000029",
    bill_number: `T454-${name}`,
    bill_date: "2026-01-01",
    due_date: "2026-12-31",
    line_items: Array.from({ length: n }, (_, i) => ({
      description: `Asset ${i + 1}`,
      quantity: 1,
      unit_price: 1000,
      vat_rate: 0,
      account_id: office.id,
    })),
  });
  expect(b.status, b.text).toBe(200);
  expect((await t.as.post(`/api/bills/${b.body.id}/approve`, {})).status).toBe(200);
  return { t, office, billId: b.body.id as string };
}

async function registerFils(billId: string): Promise<number> {
  const r = await h.sql<{ n: string }>(
    `SELECT COALESCE(SUM(ROUND(purchase_cost*100)),0)::bigint::text AS n FROM fixed_assets
      WHERE source_bill_id = $1`,
    [billId]
  );
  return Number(r[0].n);
}

async function glFils(t: Tenant, accountId: string): Promise<number> {
  const r = await h.sql<{ n: string }>(
    `SELECT COALESCE(SUM(ROUND(jl.debit*100) - ROUND(jl.credit*100)),0)::bigint::text AS n
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND jl.account_id = $2`,
    [t.company.id, accountId]
  );
  return Number(r[0].n);
}

async function credit(t: Tenant, billId: string, accountId: string, amount: number) {
  const dn = await t.as.post(`${base(t)}/debit-notes`, {
    bill_id: billId,
    note_date: "2026-02-10",
    reason: "Small price adjustment",
    lines: [{ description: "Price adjustment", amount, vat_rate: 0, account_id: accountId }],
  });
  expect(dn.status, dn.text).toBeLessThan(300);
}

describe("T-454 debit note recost ties the register to the GL", () => {
  it("4 equal assets, 0.02 credit: register drops by exactly 2 fils and equals the GL", async () => {
    const { t, office, billId } = await billWithAssets("T454Four", 4);
    const before = await registerFils(billId);
    await credit(t, billId, office.id, 0.02);
    expect(await registerFils(billId)).toBe(before - 2);
    expect(await registerFils(billId)).toBe(await glFils(t, office.id));
    const costs = await h.sql<{ c: string }>(
      `SELECT purchase_cost::text AS c FROM fixed_assets WHERE source_bill_id = $1`,
      [billId]
    );
    expect(costs.every((r) => Number(r.c) >= 999.99)).toBe(true);
  });

  it("3 equal assets, 0.01 credit: register drops by exactly 1 fil and equals the GL", async () => {
    const { t, office, billId } = await billWithAssets("T454Three", 3);
    const before = await registerFils(billId);
    await credit(t, billId, office.id, 0.01);
    expect(await registerFils(billId)).toBe(before - 1);
    expect(await registerFils(billId)).toBe(await glFils(t, office.id));
  });
});
