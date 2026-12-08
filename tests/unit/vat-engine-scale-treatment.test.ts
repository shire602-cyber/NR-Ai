/** T-728: collectReceipts scales the stored treatment row with integer-first rounding. */
import { describe, expect, it } from "vitest";
import { scaleTreatmentFils } from "../../server/tax/vat-engine";

describe("scaleTreatmentFils", () => {
  it("rounds value * cur / book once, half up", () => {
    // 27 * 13 / 6 = 58.5 exactly. The old float ratio (13 / 6 = 2.1666...) gave 58.4999 -> 58.
    expect(scaleTreatmentFils(27, 13, 6)).toBe(59);
    expect(Math.round(27 * (13 / 6))).toBe(58);
    expect(scaleTreatmentFils(51, 13, 6)).toBe(111);
  });

  it("is the identity when the document and the booked amount agree", () => {
    expect(scaleTreatmentFils(12345, 500, 500)).toBe(12345);
  });

  it("keeps the zero-denominator semantics: no booked amount scales to 0", () => {
    expect(scaleTreatmentFils(1000, 500, 0)).toBe(0);
    expect(scaleTreatmentFils(0, 0, 0)).toBe(0);
  });

  it("scales down and to zero when the document amount is zero", () => {
    expect(scaleTreatmentFils(1000, 250, 1000)).toBe(250);
    expect(scaleTreatmentFils(1000, 0, 1000)).toBe(0);
  });
});
