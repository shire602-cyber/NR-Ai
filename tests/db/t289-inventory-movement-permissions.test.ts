/**
 * T-289: manual stock movements and opening stock post real inventory journals, so they need
 * ledger.post (an employee only has documents.write). The movements route is gated centrally
 * (POLICY_RULES); product create gates in-route, and only when opening stock is > 0.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();

async function product(t: Tenant, over: Record<string, unknown> = {}) {
  return t.as.post(`/api/companies/${t.company.id}/products`, {
    name: `Widget ${Math.random().toString(36).slice(2, 7)}`,
    unitPrice: 100,
    costPrice: 10,
    ...over,
  });
}

async function plainProduct(t: Tenant) {
  const r = await product(t);
  expect(r.status, r.text).toBe(200);
  return r.body as { id: string };
}

async function journalCount(t: Tenant): Promise<number> {
  const rows = await h.sql<{ n: string }>(
    `SELECT count(*)::int AS n FROM journal_entries WHERE company_id = $1`,
    [t.company.id]
  );
  return Number(rows[0].n);
}

describe("T-289 stock movement permissions", () => {
  it("an employee gets 403 on purchase and adjustment movements and no journal is posted", async () => {
    const emp = await h.createTenant({ role: "employee" });
    const p = await plainProduct(emp);
    const bank = await accountByCode(emp, "1020");
    const before = await journalCount(emp);

    const purchase = await emp.as.post(`/api/products/${p.id}/movements`, {
      type: "purchase",
      quantity: 5,
      unitCost: 1000,
      counterAccountId: bank.id,
    });
    expect(purchase.status, purchase.text).toBe(403);

    const adjustment = await emp.as.post(`/api/products/${p.id}/movements`, {
      type: "adjustment",
      quantity: 3,
      unitCost: 1000,
    });
    expect(adjustment.status, adjustment.text).toBe(403);

    expect(await journalCount(emp)).toBe(before);
    const rows = await h.sql(`SELECT 1 FROM inventory_movements WHERE product_id = $1`, [p.id]);
    expect(rows).toHaveLength(0);
  });

  it.each(["bookkeeper", "owner"] as const)(
    "a %s posts a manual movement (200) and the journal exists",
    async (role) => {
      const t = await h.createTenant({ role });
      const p = await plainProduct(t);
      const bank = await accountByCode(t, "1020");
      const r = await t.as.post(`/api/products/${p.id}/movements`, {
        type: "purchase",
        quantity: 5,
        unitCost: 1000,
        counterAccountId: bank.id,
      });
      expect(r.status, r.text).toBe(200);
      expect(r.body.journalEntryId).toBeTruthy();
      const je = await h.sql(`SELECT status FROM journal_entries WHERE id = $1`, [
        r.body.journalEntryId,
      ]);
      expect(je).toEqual([{ status: "posted" }]);
    }
  );

  it("an employee cannot create a product with opening stock (403) but can without it (200)", async () => {
    const emp = await h.createTenant({ role: "employee" });
    const denied = await product(emp, { currentStock: 5 });
    expect(denied.status, denied.text).toBe(403);
    const left = await h.sql(`SELECT 1 FROM products WHERE company_id = $1`, [emp.company.id]);
    expect(left).toHaveLength(0);

    const ok = await product(emp);
    expect(ok.status, ok.text).toBe(200);
    expect(await journalCount(emp)).toBe(0);
  });

  it("a bookkeeper creates a product with opening stock (200) and the opening journal exists", async () => {
    const t = await h.createTenant({ role: "bookkeeper" });
    const r = await product(t, { currentStock: 5 });
    expect(r.status, r.text).toBe(200);
    const mv = await h.sql<{ journal_entry_id: string | null }>(
      `SELECT journal_entry_id FROM inventory_movements WHERE product_id = $1`,
      [r.body.id]
    );
    expect(mv).toHaveLength(1);
    expect(mv[0].journal_entry_id).toBeTruthy();
  });

  it("another tenant's product id is a 404 on movements", async () => {
    const a = await h.createTenant();
    const b = await h.createSecondTenant();
    const p = await plainProduct(a);
    const r = await b.as.post(`/api/products/${p.id}/movements`, {
      type: "adjustment",
      quantity: 1,
      unitCost: 1000,
    });
    expect(r.status, r.text).toBe(404);
  });
});
