/**
 * T-1073: the supplier debit note form lets the user say how many units go back, instead of
 * always sending the whole billed quantity (a AED 200 credit on 10 x AED 100 took all 10 out of
 * stock). Pure helpers, no render.
 */
import { describe, expect, it } from "vitest";
import {
  debitNoteRequestLines,
  linesFromBill,
  returnQuantityValid,
  withPriceOnly,
  withReturnQuantity,
} from "../../client/src/lib/debit-note-form";

const stocked = () =>
  linesFromBill([
    {
      description: "Widgets",
      amount: "1000.00",
      vat_rate: "5",
      account_id: "acc-1",
      product_id: "prod-1",
      stock_item: true,
      product_cogs_account_id: "cogs-1",
      quantity: "10",
    },
  ])[0];

describe("T-1073 debit note return quantity", () => {
  it("starts at the billed quantity and remembers what was billed", () => {
    const l = stocked();
    expect(l.quantity).toBe(10);
    expect(l.billedQuantity).toBe(10);
    expect(l.billedAmountFils).toBe(100_000);
  });

  it("the credit follows the units returned (2 of 10 at 1,000 is 200)", () => {
    const l = withReturnQuantity(stocked(), "2");
    expect(l.quantity).toBe(2);
    expect(l.amount).toBe("200.00");
  });

  it("clamps to 1..billed and never leaves a non-number", () => {
    expect(withReturnQuantity(stocked(), "99").quantity).toBe(10);
    expect(withReturnQuantity(stocked(), "0").quantity).toBe(1);
    expect(withReturnQuantity(stocked(), "abc").quantity).toBe(1);
  });

  it("a line with no stock item is left alone", () => {
    const plain = { ...stocked(), productId: null };
    expect(withReturnQuantity(plain, "3")).toBe(plain);
  });

  it("the request carries the chosen quantity, not the billed one", () => {
    const [line] = debitNoteRequestLines([withReturnQuantity(stocked(), "2")]);
    expect(line).toMatchObject({ product_id: "prod-1", quantity: 2, amount: "200.00" });
  });

  it("validates whole units within the billed quantity", () => {
    expect(returnQuantityValid({ ...stocked(), quantity: 3 })).toBe(true);
    expect(returnQuantityValid({ ...stocked(), quantity: 11 })).toBe(false);
    expect(returnQuantityValid({ ...stocked(), quantity: 0 })).toBe(false);
    expect(returnQuantityValid({ ...stocked(), quantity: 1.5 })).toBe(false);
  });

  it("a service or untracked line keeps its fractional quantity and is not a stock return", () => {
    const [svc] = linesFromBill([
      {
        description: "Consulting",
        amount: "250.00",
        vat_rate: "5",
        account_id: "acc-2",
        product_id: "svc-1",
        stock_item: false,
        quantity: "2.5",
      },
    ]);
    expect(svc.productId).toBeNull();
    expect(debitNoteRequestLines([svc])[0]).not.toHaveProperty("product_id");
    expect(debitNoteRequestLines([svc])[0]).not.toHaveProperty("quantity");
    expect(returnQuantityValid(svc)).toBe(true);
  });

  it("price reduction only sends no product, so stock does not move, and defaults to cost of sales", () => {
    const l = withPriceOnly(stocked(), true);
    expect(l.accountId).toBe("cogs-1");
    const [req] = debitNoteRequestLines([{ ...l, amount: "200.00" }]);
    expect(req).not.toHaveProperty("product_id");
    expect(req).toMatchObject({ amount: "200.00", account_id: "cogs-1" });
    expect(returnQuantityValid({ ...l, quantity: 99 })).toBe(true);
    expect(withPriceOnly(l, false).accountId).toBe("");
    expect(withReturnQuantity(l, "2").quantity).toBe(10);
  });
});
