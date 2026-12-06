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
});
