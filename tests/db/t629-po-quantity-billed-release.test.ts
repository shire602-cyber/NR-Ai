/**
 * T-629: purchase_order_lines.quantity_billed was only ever incremented (convert-to-bill). It is
 * now released when the linked bill is voided, rejected, deleted, or has its line quantity edited,
 * and re-taken when a rejected bill is resubmitted. It never goes below 0.
 */
process.env.DB_POOL_MAX = "1";

import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function billedPo(t: Tenant, quantity = 10, billQuantity?: number) {
  const po = await t.as.post(`/api/companies/${t.company.id}/purchase-orders`, {
    vendorName: "Acme Supplies",
    date: "2026-01-15",
    lines: [{ description: "Chairs", quantity, unitPrice: 100, vatRate: 5 }],
  });
  expect(po.status, po.text).toBe(201);
  expect((await t.as.post(`/api/purchase-orders/${po.body.id}/approve`, {})).status).toBe(200);
  const lineId = po.body.lines[0].id as string;
  const conv = await t.as.post(`/api/purchase-orders/${po.body.id}/convert-to-bill`, {
    billDate: "2026-01-21",
    ...(billQuantity ? { lines: [{ lineId, quantity: billQuantity }] } : {}),
  });
  expect(conv.status, conv.text).toBe(201);
  return { poId: po.body.id as string, lineId, billId: conv.body.bill.id as string };
}

async function billed(lineId: string): Promise<number> {
  const r = await h.sql(`SELECT quantity_billed AS q FROM purchase_order_lines WHERE id = $1`, [
    lineId,
  ]);
  return Number(r[0].q);
}

describe("T-629 PO quantity_billed release", () => {
  it("void releases the billed quantity back to 0", async () => {
    const t = await h.createTenant();
    const { lineId, billId } = await billedPo(t);
    expect(await billed(lineId)).toBe(10);
    const v = await t.as.post(`/api/bills/${billId}/void`, {});
    expect(v.status, v.text).toBe(200);
    expect(await billed(lineId)).toBe(0);
  });

  it("reject releases, resubmit takes it again, and a second reject releases once", async () => {
    const t = await h.createTenant();
    const { lineId, billId } = await billedPo(t);
    const rej = await t.as.post(`/api/bills/${billId}/reject`, { reason: "wrong vendor" });
    expect(rej.status, rej.text).toBe(200);
    expect(await billed(lineId)).toBe(0);
    const sub = await t.as.post(`/api/bills/${billId}/submit`, {});
    expect(sub.status, sub.text).toBe(200);
    expect(await billed(lineId)).toBe(10);
    expect((await t.as.post(`/api/bills/${billId}/reject`, { reason: "again" })).status).toBe(200);
    expect(await billed(lineId)).toBe(0);
  });

  it("delete of a pending bill releases; deleting an already-rejected bill does not go below 0", async () => {
    const t = await h.createTenant();
    const a = await billedPo(t);
    expect((await t.as.delete(`/api/bills/${a.billId}`)).status).toBe(200);
    expect(await billed(a.lineId)).toBe(0);
    const b = await billedPo(t, 10, 4);
    expect(await billed(b.lineId)).toBe(4);
    expect((await t.as.post(`/api/bills/${b.billId}/reject`, { reason: "no" })).status).toBe(200);
    expect((await t.as.delete(`/api/bills/${b.billId}`)).status).toBe(200);
    expect(await billed(b.lineId)).toBe(0);
  });

  it("editing a line quantity moves quantity_billed by the difference", async () => {
    const t = await h.createTenant();
    const { lineId, billId } = await billedPo(t, 10, 6);
    expect(await billed(lineId)).toBe(6);
    const down = await t.as.patch(`/api/bills/${billId}`, {
      line_items: [{ description: "Chairs", quantity: 2, unit_price: 100, vat_rate: 5 }],
    });
    expect(down.status, down.text).toBe(200);
    expect(await billed(lineId)).toBe(2);
    const over = await t.as.patch(`/api/bills/${billId}`, {
      line_items: [{ description: "Chairs", quantity: 11, unit_price: 100, vat_rate: 5 }],
    });
    expect(over.status, over.text).toBe(409);
    expect(await billed(lineId)).toBe(2);
    const up = await t.as.patch(`/api/bills/${billId}`, {
      line_items: [{ description: "Chairs", quantity: 10, unit_price: 100, vat_rate: 5 }],
    });
    expect(up.status, up.text).toBe(200);
    expect(await billed(lineId)).toBe(10);
  });

  async function manualBill(t: Tenant, lineId: string, quantity: number, number: string) {
    return t.as.post(`/api/companies/${t.company.id}/bills`, {
      vendor_name: "Acme Supplies",
      bill_number: number,
      bill_date: "2026-01-22",
      due_date: "2026-02-21",
      line_items: [
        {
          description: "Chairs",
          quantity,
          unit_price: 100,
          vat_rate: 5,
          purchase_order_line_id: lineId,
        },
      ],
    });
  }

  it("legacy drift: a stale counter that still counts a rejected bill is corrected on resubmit", async () => {
    const t = await h.createTenant();
    const { lineId, billId } = await billedPo(t, 10, 4);
    expect((await t.as.post(`/api/bills/${billId}/reject`, { reason: "x" })).status).toBe(200);
    // Simulate pre-deploy state: rejected bill never released its quantity.
    await h.sql(`UPDATE purchase_order_lines SET quantity_billed = 4 WHERE id = $1`, [lineId]);
    const sub = await t.as.post(`/api/bills/${billId}/submit`, {});
    expect(sub.status, sub.text).toBe(200);
    expect(await billed(lineId)).toBe(4);
  });

  it("legacy drift: voiding another bill corrects an inflated counter", async () => {
    const t = await h.createTenant();
    const a = await billedPo(t, 10, 4);
    const b = await manualBill(t, a.lineId, 3, "M-1");
    expect(b.status, b.text).toBe(200);
    expect(await billed(a.lineId)).toBe(7);
    await h.sql(`UPDATE purchase_order_lines SET quantity_billed = 9 WHERE id = $1`, [a.lineId]);
    expect((await t.as.post(`/api/bills/${b.body.id}/void`, {})).status).toBe(200);
    expect(await billed(a.lineId)).toBe(4);
  });

  it("a manual PO-linked bill claims quantity; voiding it keeps the convert bill's quantity; over-ordered is refused", async () => {
    const t = await h.createTenant();
    const a = await billedPo(t, 10, 6);
    const b = await manualBill(t, a.lineId, 3, "M-2");
    expect(b.status, b.text).toBe(200);
    expect(await billed(a.lineId)).toBe(9);
    const over = await manualBill(t, a.lineId, 2, "M-3");
    expect(over.status, over.text).toBe(409);
    expect(over.body.code).toBe("PO_OVER_BILLED");
    expect(await billed(a.lineId)).toBe(9);
    expect((await t.as.post(`/api/bills/${b.body.id}/void`, {})).status).toBe(200);
    expect(await billed(a.lineId)).toBe(6);
  });

  it("two bills sharing one PO line: each release leaves the other's quantity", async () => {
    const t = await h.createTenant();
    const a = await billedPo(t, 10, 4);
    const b = await manualBill(t, a.lineId, 5, "M-4");
    expect(b.status, b.text).toBe(200);
    expect(await billed(a.lineId)).toBe(9);
    expect((await t.as.post(`/api/bills/${a.billId}/reject`, { reason: "x" })).status).toBe(200);
    expect(await billed(a.lineId)).toBe(5);
    expect((await t.as.delete(`/api/bills/${b.body.id}`)).status).toBe(200);
    expect(await billed(a.lineId)).toBe(0);
  });

  it("revising an approved bill recomputes the PO line", async () => {
    const t = await h.createTenant();
    const a = await billedPo(t, 10, 6);
    const ok = await t.as.post(`/api/bills/${a.billId}/approve`, {});
    expect(ok.status, ok.text).toBe(200);
    const revise = async (quantity: number) => {
      const detail = await t.as.get(`/api/bills/${a.billId}`);
      const line = detail.body.line_items[0];
      return t.as.post(`/api/bills/${a.billId}/revise`, {
        reason: "qty",
        line_items: [
          {
            id: line.id,
            description: "Chairs",
            quantity,
            unit_price: 100,
            vat_rate: 5,
          },
        ],
      });
    };
    const down = await revise(2);
    expect(down.status, down.text).toBe(200);
    expect(await billed(a.lineId)).toBe(2);
    const over = await revise(11);
    expect(over.status, over.text).toBe(409);
    expect(await billed(a.lineId)).toBe(2);
  });

  it("T-707: a stale quantity_billed (pre-deploy voided bill still counted) is released on convert", async () => {
    const t = await h.createTenant();
    const a = await billedPo(t);
    expect(await billed(a.lineId)).toBe(10);
    // Simulate a bill voided by pre-deploy code: status void, quantity_billed never released.
    await h.sql(`UPDATE vendor_bills SET status = 'void' WHERE id = $1`, [a.billId]);
    expect(await billed(a.lineId)).toBe(10);
    const again = await t.as.post(`/api/purchase-orders/${a.poId}/convert-to-bill`, {
      billDate: "2026-01-22",
    });
    expect(again.status, again.text).toBe(201);
    expect(again.body.bill.id).not.toBe(a.billId);
    expect(await billed(a.lineId)).toBe(10);
    // A live bill still blocks a further convert (nothing outstanding).
    const third = await t.as.post(`/api/purchase-orders/${a.poId}/convert-to-bill`, {});
    expect(third.status, third.text).toBe(409);
  });

  it("T-707: recurring bill templates never carry purchase_order_line_id (save and run)", async () => {
    const t = await h.createTenant();
    const a = await billedPo(t, 10, 4);
    const base = `/api/companies/${t.company.id}/recurring-bills`;
    const rec = await t.as.post(base, {
      name: "Chairs monthly",
      frequency: "monthly",
      next_run_on: "2026-02-01",
      template: {
        vendor_name: "Acme Supplies",
        line_items: [
          {
            description: "Chairs",
            quantity: 4,
            unit_price: 100,
            vat_rate: 5,
            purchase_order_line_id: a.lineId,
          },
        ],
      },
    });
    expect(rec.status, rec.text).toBe(201);
    const stored = async () => {
      const r = await h.sql<{ template: { line_items: Array<Record<string, unknown>> } }>(
        `SELECT template FROM recurring_bills WHERE id = $1`,
        [rec.body.id]
      );
      return r[0].template.line_items[0];
    };
    expect(await stored()).not.toHaveProperty("purchase_order_line_id");
    // A template saved before this change may still hold the link: the run strips it too.
    await h.sql(
      `UPDATE recurring_bills SET template = jsonb_set(template, '{line_items,0,purchase_order_line_id}', to_jsonb($2::text)) WHERE id = $1`,
      [rec.body.id, a.lineId]
    );
    expect(await stored()).toHaveProperty("purchase_order_line_id");
    const run = await t.as.post(`${base}/${rec.body.id}/run`, {});
    expect(run.status, run.text).toBe(200);
    expect(run.body.created).toBe(true);
    const links = await h.sql<{ n: string }>(
      `SELECT count(*)::text AS n FROM bill_line_items WHERE bill_id = $1 AND purchase_order_line_id IS NOT NULL`,
      [run.body.bill.id]
    );
    expect(Number(links[0].n)).toBe(0);
    expect(await billed(a.lineId)).toBe(4);
  });

  it("T-707: a live bill with an unlinked line keeps its stored quantity (convert does not free it)", async () => {
    const t = await h.createTenant();
    const a = await billedPo(t);
    // Pre-fix edit lost the link on the live bill's line; quantity_billed is still correct (10).
    await h.sql(`UPDATE bill_line_items SET purchase_order_line_id = NULL WHERE bill_id = $1`, [
      a.billId,
    ]);
    expect(await billed(a.lineId)).toBe(10);
    const again = await t.as.post(`/api/purchase-orders/${a.poId}/convert-to-bill`, {});
    expect(again.status, again.text).toBe(409);
    expect(again.body.code).toBe("PO_NOTHING_TO_BILL");
    expect(await billed(a.lineId)).toBe(10);
  });
});
