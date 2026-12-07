/** T-624: progress billing of a quote keeps its line and document discounts. */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";
import { dubaiToday } from "../helpers/dates";

const h = useHarness();
const cents = (n: unknown) => Math.round(Number(n) * 100);

describe("[T-624] quote progress billing discounts", () => {
  it("bills a discounted quote in two stages that sum exactly to the quote", async () => {
    const t = await h.createTenant();
    const q = await t.as.post(`/api/companies/${t.company.id}/quotes`, {
      customerName: "Staged Co",
      date: dubaiToday(),
      discountType: "amount",
      discountValue: 7.77,
      lines: [
        {
          description: "Build",
          quantity: 3,
          unitPrice: 33.33,
          vatRate: 5,
          discountType: "amount",
          discountValue: 10,
        },
        { description: "Fit-out", quantity: 1, unitPrice: 50, vatRate: 5 },
      ],
    });
    expect(q.status, q.text).toBe(201);
    const quoteSubtotal = cents(q.body.subtotal);
    const quoteVat = cents(q.body.vatAmount);
    const quoteTotal = cents(q.body.total);

    const s1 = await t.as.post(`/api/quotes/${q.body.id}/convert-to-invoice`, {
      lines: [{ quoteLineId: q.body.lines[0].id, quantity: 1 }],
    });
    expect(s1.status, s1.text).toBe(200);
    expect(s1.body.fullyBilled).toBe(false);
    // Not full price: gross 33.33 minus its share of both discounts.
    expect(cents(s1.body.invoice.subtotal)).toBeLessThan(3333);

    const s2 = await t.as.post(`/api/quotes/${q.body.id}/convert-to-invoice`, {});
    expect(s2.status, s2.text).toBe(200);
    expect(s2.body.fullyBilled).toBe(true);

    const invs = [s1.body.invoice, s2.body.invoice];
    expect(invs.reduce((s, i) => s + cents(i.subtotal), 0)).toBe(quoteSubtotal);
    // Per-line rounding per document: VAT (and so the total) is within 1 fil per stage.
    const sumOf = (f: (i: (typeof invs)[number]) => number) => invs.reduce((s, i) => s + f(i), 0);
    expect(Math.abs(sumOf((i) => cents(i.total)) - quoteTotal)).toBeLessThanOrEqual(invs.length);
    expect(Math.abs(sumOf((i) => cents(i.vatAmount)) - quoteVat)).toBeLessThanOrEqual(invs.length);
    for (const i of invs) {
      expect(Math.abs(cents(i.vatAmount) - cents(i.subtotal) * 0.05)).toBeLessThan(1);
    }
  });

  it("rejects a convert request that names the same quote line twice", async () => {
    const t = await h.createTenant();
    const q = await t.as.post(`/api/companies/${t.company.id}/quotes`, {
      customerName: "Dup Co",
      date: dubaiToday(),
      lines: [{ description: "Build", quantity: 3, unitPrice: 10, vatRate: 5 }],
    });
    expect(q.status, q.text).toBe(201);
    const id = q.body.lines[0].id;
    const r = await t.as.post(`/api/quotes/${q.body.id}/convert-to-invoice`, {
      lines: [
        { quoteLineId: id, quantity: 3 },
        { quoteLineId: id, quantity: 3 },
      ],
    });
    expect(r.status, r.text).toBe(400);
  });

  it("blocks changing the discount of a partly billed quote", async () => {
    const t = await h.createTenant();
    const q = await t.as.post(`/api/companies/${t.company.id}/quotes`, {
      customerName: "Part Co",
      date: dubaiToday(),
      lines: [{ description: "Build", quantity: 4, unitPrice: 10, vatRate: 5 }],
    });
    expect(q.status, q.text).toBe(201);
    const s1 = await t.as.post(`/api/quotes/${q.body.id}/convert-to-invoice`, {
      lines: [{ quoteLineId: q.body.lines[0].id, quantity: 1 }],
    });
    expect(s1.status, s1.text).toBe(200);
    const sent = await t.as.patch(`/api/quotes/${q.body.id}/status`, { status: "sent" });
    expect(sent.status, sent.text).toBe(200);
    const put = await t.as.put(`/api/quotes/${q.body.id}`, {
      discountType: "amount",
      discountValue: 5,
    });
    expect(put.status, put.text).toBe(409);
  });
});
