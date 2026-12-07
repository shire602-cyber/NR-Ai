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
    expect(invs.reduce((s, i) => s + cents(i.total), 0)).toBe(quoteTotal);
    // Each invoice's VAT is 5% of its own net (within a fils), and the stages sum to the quote's.
    for (const i of invs) {
      expect(Math.abs(cents(i.vatAmount) - cents(i.subtotal) * 0.05)).toBeLessThan(1);
    }
    expect(invs.reduce((s, i) => s + cents(i.vatAmount), 0)).toBe(quoteVat);
  });
});
