import { describe, expect, it } from "vitest";
import { formatMovementQuantity, movementSign } from "../../client/src/lib/inventoryMovement";

describe("T-688 inventory movement sign", () => {
  it("shows + for a positive adjustment", () => {
    expect(formatMovementQuantity("adjustment", 5)).toBe("+5");
  });

  it("shows a minus for a negative adjustment, not +", () => {
    expect(formatMovementQuantity("adjustment", -5)).toBe("−5");
    expect(movementSign("adjustment", -5)).toBe("−");
  });

  it("shows no sign for zero", () => {
    expect(formatMovementQuantity("adjustment", 0)).toBe("0");
  });

  it("keeps sales negative and purchases/returns positive", () => {
    expect(formatMovementQuantity("sale", 3)).toBe("−3");
    expect(formatMovementQuantity("sale", -3)).toBe("−3");
    expect(formatMovementQuantity("purchase", 3)).toBe("+3");
    expect(formatMovementQuantity("return", 2)).toBe("+2");
  });
});
