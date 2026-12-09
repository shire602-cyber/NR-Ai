/**
 * T-689: the inventory movement table derives the quantity sign from the stored movement, so a
 * signed transfer_out / adjustment / reversal shows "-" and not a blanket "+".
 */
import { describe, expect, it } from "vitest";
import {
  inventoryMovementSign,
  inventoryStockChange,
} from "../../client/src/pages/reports/model/inventoryMovementSign";

describe("T-689 inventory movement sign", () => {
  it("shows '-' for a signed transfer_out and '+' for transfer_in", () => {
    expect(inventoryMovementSign("transfer_out", -5)).toBe("-");
    expect(inventoryMovementSign("transfer_in", 5)).toBe("+");
  });

  it("keeps sale as '-' whether stored signed or unsigned, purchase/return as '+'", () => {
    expect(inventoryMovementSign("sale", 3)).toBe("-");
    expect(inventoryMovementSign("sale", -3)).toBe("-");
    expect(inventoryMovementSign("purchase", 4)).toBe("+");
    expect(inventoryMovementSign("return", -4)).toBe("+");
  });

  it("derives the sign of adjustment, stocktake, reversal and opening from the quantity", () => {
    expect(inventoryMovementSign("adjustment", -2)).toBe("-");
    expect(inventoryMovementSign("adjustment", 2)).toBe("+");
    expect(inventoryMovementSign("reversal", -7)).toBe("-");
    expect(inventoryMovementSign("stocktake", 1)).toBe("+");
    expect(inventoryMovementSign("opening", 10)).toBe("+");
  });

  it("shows no sign for movements that never change units", () => {
    expect(inventoryMovementSign("write_down", 5)).toBe("");
    expect(inventoryMovementSign("cost_adjustment", 0)).toBe("");
    expect(inventoryStockChange("grni_clear", 9)).toBe(0);
  });
});
