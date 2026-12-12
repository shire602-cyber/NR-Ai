/**
 * T-1074A: moneyToFils reads only plain amounts. Anything else is null (an error for the user),
 * never a different number: "1.5E+3" is not 1.53, "1/2" is not 12, "(-100)" is not +100.
 */
import { describe, expect, it } from "vitest";
import { moneyToFils } from "../../server/services/migration-import/mappers";

describe("moneyToFils (T-1074A)", () => {
  it.each(["1.5E+3", "1E+06", "1/2", "100%", "(-100)", "100-", "12abc3", "1,5", "1.000,00", "1-2"])(
    "refuses %s instead of reading another number",
    (raw) => {
      expect(moneyToFils(raw)).toBeNull();
    }
  );

  it.each([
    ["AED 1,000.50", 100050],
    ["Dhs. 1,000", 100000],
    ["د.إ 1,000", 100000],
    ["درهم 25", 2500],
    ["'1,000", 100000],
    ["1 000", 100000],
    ["$1,000", 100000],
    ["(1,000.00)", -100000],
    ["AED (100)", -10000],
    ["-5", -500],
    ["+5", 500],
    ["1,000.00 Cr", 100000],
    ["١٬٢٣٤٫٥٠", 123450],
    ["AED.50", 50],
    ["Dr.50", 50],
    ["Cr.50", 50],
    ["AED100", 10000],
    ["100AED", 10000],
  ])("reads %s", (raw, fils) => {
    expect(moneyToFils(raw)).toBe(fils);
  });

  it.each(["-", "–", "—", "AED -", "AED –"])("reads a lone dash %s as zero", (raw) => {
    expect(moneyToFils(raw)).toBe(0);
  });

  it("keeps blank as null", () => {
    expect(moneyToFils("")).toBeNull();
    expect(moneyToFils("   ")).toBeNull();
  });
});
