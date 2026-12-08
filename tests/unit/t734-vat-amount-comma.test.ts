import { describe, expect, it } from "vitest";
import { evaluateAmountStrict } from "@shared/vat-workpaper-grid";

describe("T-734 decimal-comma amounts are unreadable", () => {
  it.each(["12,50", "1.250,50", "1,25", "1,2345", "12,3456", "1,250,5", ",500", "1,25+2"])(
    "rejects %s",
    (input) => {
      expect(evaluateAmountStrict(input)).toEqual({ value: null, error: true });
    }
  );

  it.each([
    ["1,250", 1250],
    ["1,250.50", 1250.5],
    ["12,345,678.9", 12345678.9],
    ["1250.5", 1250.5],
    ["-1,000", -1000],
    ["AED 1,000+2,500", 3500],
    ["1 250", 1250],
  ])("reads %s", (input, value) => {
    expect(evaluateAmountStrict(input)).toEqual({ value, error: false });
  });
});
