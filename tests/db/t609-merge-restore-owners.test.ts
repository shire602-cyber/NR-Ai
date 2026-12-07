/**
 * T-609: merge restore with several cascade owners, nullable references to dropped rows, and
 * grandchild chains. stocktake_lines has two cascade owners (stocktakes, products);
 * purchase_order_receipt_lines has two (receipts, purchase_order_lines); bill_line_items points at
 * purchase_order_lines with a nullable ON DELETE SET NULL reference.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function backup(t: Tenant, name: string) {
  const r = await t.as.post(`/api/companies/${t.company.id}/backups`, { name });
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
}

async function merge(t: Tenant, backupId: string) {
  const r = await t.as.post(`/api/backups/${backupId}/restore`, {
    mode: "merge",
    confirmRestore: true,
  });
  expect(r.status, r.text).toBe(200);
}

async function one(sqlText: string, params: unknown[]) {
  const rows = await h.sql<{ id: string }>(sqlText, params);
  return rows[0].id;
}

async function stocktakeFixture(t: Tenant) {
  const product = await one(
    `INSERT INTO products (company_id, name) VALUES ($1, 'T-609 product') RETURNING id`,
    [t.company.id]
  );
  const stocktake = await one(
    `INSERT INTO stocktakes (company_id, count_date) VALUES ($1, '2026-01-31') RETURNING id`,
    [t.company.id]
  );
  const line = await one(
    `INSERT INTO stocktake_lines (stocktake_id, product_id, system_qty, counted_qty)
     VALUES ($1, $2, 5, 4) RETURNING id`,
    [stocktake, product]
  );
  return { product, stocktake, line };
}

const stocktakeLineIds = async (stocktakeId: string) =>
  (
    await h.sql<{ id: string }>(
      `SELECT id FROM stocktake_lines WHERE stocktake_id = $1 ORDER BY id`,
      [stocktakeId]
    )
  ).map((r) => r.id);

async function poFixture(t: Tenant, number: string) {
  const po = await one(
    `INSERT INTO purchase_orders (company_id, number, vendor_name, date)
     VALUES ($1, $2, 'T-609 vendor', '2026-01-10') RETURNING id`,
    [t.company.id, number]
  );
  const line = await one(
    `INSERT INTO purchase_order_lines (purchase_order_id, description, quantity, unit_price)
     VALUES ($1, 'T-609 line', 2, 1000) RETURNING id`,
    [po]
  );
  return { po, line };
}

describe("T-609 merge restore owners and references", () => {
  it("re-adds a two-owner child when one owner is live and the other is restored by the merge", async () => {
    const t = await h.createTenant({ name: "T609 owners" });
    const f = await stocktakeFixture(t);
    const backupId = await backup(t, "T-609 a");
    // Deleting the product cascades the stocktake line; the stocktake stays live.
    await h.sql(`DELETE FROM products WHERE id = $1`, [f.product]);
    expect(await stocktakeLineIds(f.stocktake)).toHaveLength(0);

    await merge(t, backupId);

    const [p] = await h.sql<{ id: string }>(`SELECT id FROM products WHERE id = $1`, [f.product]);
    expect(p.id).toBe(f.product);
    expect(await stocktakeLineIds(f.stocktake)).toEqual([f.line]);
  });

  it("does not re-add a two-owner child when both owners are live", async () => {
    const t = await h.createTenant({ name: "T609 both live" });
    const f = await stocktakeFixture(t);
    const backupId = await backup(t, "T-609 b");
    // The live line set is rewritten with a new id.
    await h.sql(`DELETE FROM stocktake_lines WHERE id = $1`, [f.line]);
    const replacement = await one(
      `INSERT INTO stocktake_lines (stocktake_id, product_id, system_qty, counted_qty)
       VALUES ($1, $2, 5, 3) RETURNING id`,
      [f.stocktake, f.product]
    );

    await merge(t, backupId);

    expect(await stocktakeLineIds(f.stocktake)).toEqual([replacement]);
  });

  it("nulls a nullable reference to a dropped row instead of failing the insert", async () => {
    const t = await h.createTenant({ name: "T609 nullable ref" });
    const f = await poFixture(t, "PO-T609-1");
    const bill = await one(
      `INSERT INTO vendor_bills (company_id, vendor_name, bill_date)
       VALUES ($1, 'T-609 vendor', '2026-01-12') RETURNING id`,
      [t.company.id]
    );
    const billLine = await one(
      `INSERT INTO bill_line_items (bill_id, description, unit_price, purchase_order_line_id)
       VALUES ($1, 'T-609 bill line', 1000, $2) RETURNING id`,
      [bill, f.line]
    );
    const backupId = await backup(t, "T-609 c");
    // The bill is deleted live; the PO stays and its line is replaced under a new id.
    await h.sql(`DELETE FROM vendor_bills WHERE id = $1`, [bill]);
    await h.sql(`DELETE FROM purchase_order_lines WHERE id = $1`, [f.line]);
    const replacement = await one(
      `INSERT INTO purchase_order_lines (purchase_order_id, description, quantity, unit_price)
       VALUES ($1, 'T-609 line v2', 2, 1000) RETURNING id`,
      [f.po]
    );

    await merge(t, backupId);

    const [restored] = await h.sql<{ id: string; purchase_order_line_id: string | null }>(
      `SELECT id, purchase_order_line_id FROM bill_line_items WHERE id = $1`,
      [billLine]
    );
    expect(restored.id).toBe(billLine);
    expect(restored.purchase_order_line_id).toBeNull();
    const lines = await h.sql<{ id: string }>(
      `SELECT id FROM purchase_order_lines WHERE purchase_order_id = $1`,
      [f.po]
    );
    expect(lines.map((l) => l.id)).toEqual([replacement]);
  });

  it("drops a child whose owner was dropped, while the receipt itself is restored", async () => {
    const t = await h.createTenant({ name: "T609 grandchild" });
    const f = await poFixture(t, "PO-T609-2");
    const receipt = await one(
      `INSERT INTO purchase_order_receipts (company_id, purchase_order_id, received_date)
       VALUES ($1, $2, '2026-01-20') RETURNING id`,
      [t.company.id, f.po]
    );
    await h.sql(
      `INSERT INTO purchase_order_receipt_lines (receipt_id, purchase_order_line_id, quantity)
       VALUES ($1, $2, 1)`,
      [receipt, f.line]
    );
    const backupId = await backup(t, "T-609 d");
    // Live: the receipt (and its line) is gone and the PO line is replaced.
    await h.sql(`DELETE FROM purchase_order_receipts WHERE id = $1`, [receipt]);
    await h.sql(`DELETE FROM purchase_order_lines WHERE id = $1`, [f.line]);
    const replacement = await one(
      `INSERT INTO purchase_order_lines (purchase_order_id, description, quantity, unit_price)
       VALUES ($1, 'T-609 line v2', 2, 1000) RETURNING id`,
      [f.po]
    );

    await merge(t, backupId);

    const lines = await h.sql<{ id: string }>(
      `SELECT id FROM purchase_order_lines WHERE purchase_order_id = $1`,
      [f.po]
    );
    expect(lines.map((l) => l.id)).toEqual([replacement]);
    const receipts = await h.sql<{ id: string }>(
      `SELECT id FROM purchase_order_receipts WHERE purchase_order_id = $1`,
      [f.po]
    );
    // Receipts are company-scoped, so the deleted receipt comes back; its line does not, because
    // its PO line owner was dropped and no longer exists.
    expect(receipts.map((r) => r.id)).toEqual([receipt]);
    const receiptLines = await h.sql<{ id: string }>(
      `SELECT id FROM purchase_order_receipt_lines WHERE receipt_id = $1`,
      [receipt]
    );
    expect(receiptLines).toHaveLength(0);
  });

  it("re-adds a receipt line when only its receipt was deleted live and the PO line is live", async () => {
    const t = await h.createTenant({ name: "T609 receipt only" });
    const f = await poFixture(t, "PO-T609-4");
    const receipt = await one(
      `INSERT INTO purchase_order_receipts (company_id, purchase_order_id, received_date)
       VALUES ($1, $2, '2026-01-20') RETURNING id`,
      [t.company.id, f.po]
    );
    const receiptLine = await one(
      `INSERT INTO purchase_order_receipt_lines (receipt_id, purchase_order_line_id, quantity)
       VALUES ($1, $2, 1) RETURNING id`,
      [receipt, f.line]
    );
    const backupId = await backup(t, "T-609 f");
    await h.sql(`DELETE FROM purchase_order_receipts WHERE id = $1`, [receipt]);

    await merge(t, backupId);

    expect(
      await h.sql(`SELECT 1 FROM purchase_order_receipts WHERE id = $1`, [receipt])
    ).toHaveLength(1);
    const lines = await h.sql<{ id: string }>(
      `SELECT id FROM purchase_order_receipt_lines WHERE receipt_id = $1`,
      [receipt]
    );
    expect(lines.map((l) => l.id)).toEqual([receiptLine]);
  });

  it("brings a restored parent back with its child and grandchild", async () => {
    const t = await h.createTenant({ name: "T609 chain" });
    const f = await poFixture(t, "PO-T609-3");
    const receipt = await one(
      `INSERT INTO purchase_order_receipts (company_id, purchase_order_id, received_date)
       VALUES ($1, $2, '2026-01-20') RETURNING id`,
      [t.company.id, f.po]
    );
    const receiptLine = await one(
      `INSERT INTO purchase_order_receipt_lines (receipt_id, purchase_order_line_id, quantity)
       VALUES ($1, $2, 1) RETURNING id`,
      [receipt, f.line]
    );
    const backupId = await backup(t, "T-609 e");
    await h.sql(`DELETE FROM purchase_orders WHERE id = $1`, [f.po]);

    await merge(t, backupId);

    expect(await h.sql(`SELECT 1 FROM purchase_orders WHERE id = $1`, [f.po])).toHaveLength(1);
    expect(await h.sql(`SELECT 1 FROM purchase_order_lines WHERE id = $1`, [f.line])).toHaveLength(
      1
    );
    expect(
      await h.sql(`SELECT 1 FROM purchase_order_receipts WHERE id = $1`, [receipt])
    ).toHaveLength(1);
    expect(
      await h.sql(`SELECT 1 FROM purchase_order_receipt_lines WHERE id = $1`, [receiptLine])
    ).toHaveLength(1);
  });
});
