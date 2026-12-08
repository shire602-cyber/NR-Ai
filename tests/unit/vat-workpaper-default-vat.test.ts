import { describe, expect, it } from "vitest";
import { defaultVatAmount } from "../../shared/vat-workpaper-grid";

describe("T-639: default 5% VAT in integer fils, half-up", () => {
  it.each([
    [0.7, 0.04],
    [2.9, 0.15],
    [20.7, 1.04],
    [100, 5],
    [0.1, 0.01],
    [0, 0],
  ])("5%% of %s is %s", (amount, vat) => {
    expect(defaultVatAmount(amount)).toBe(vat);
  });
});
