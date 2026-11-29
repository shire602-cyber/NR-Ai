/**
 * A1: the pure rules of the E-invoicing package's internal document cap (the counting itself is
 * covered against a real database in tests/db/a1-einvoice-package.test.ts).
 */
import { describe, expect, it } from "vitest";
import {
  INTERNAL_DOCUMENTS_PER_YEAR,
  computeAllowance,
  subscriptionYearIndex,
  subscriptionYearStart,
} from "../../server/services/billing/einvoice-allowance";

describe("subscription year", () => {
  it("rolls on the anniversary of the activation day, not on 1 January", () => {
    expect(subscriptionYearIndex("2026-03-15", new Date("2026-03-14T23:00:00Z"))).toBe(0);
    expect(subscriptionYearIndex("2026-03-15", new Date("2027-03-14T12:00:00Z"))).toBe(0);
    expect(subscriptionYearIndex("2026-03-15", new Date("2027-03-15T00:00:00Z"))).toBe(1);
    expect(subscriptionYearIndex("2026-03-15", new Date("2029-06-01T00:00:00Z"))).toBe(3);
    expect(subscriptionYearStart("2026-03-15", 2)).toBe("2028-03-15");
  });
});

describe("computeAllowance", () => {
  it("is the per-year cap in the first year", () => {
    expect(computeAllowance(new Map(), 0)).toMatchObject({
      allowance: INTERNAL_DOCUMENTS_PER_YEAR,
      used: 0,
      remaining: INTERNAL_DOCUMENTS_PER_YEAR,
      carriedOver: 0,
    });
  });

  it("carries unused documents into the next year, and again into the one after", () => {
    const y1 = computeAllowance(new Map([[0, 500]]), 1);
    expect(y1).toMatchObject({ allowance: 3500, carriedOver: 1500 });
    // Year 1 used nothing: year 2 starts with 2,000 + 3,500.
    expect(computeAllowance(new Map([[0, 500]]), 2)).toMatchObject({
      allowance: 5500,
      carriedOver: 3500,
    });
  });

  it("a year that went over carries nothing", () => {
    expect(computeAllowance(new Map([[0, 2600]]), 1)).toMatchObject({
      allowance: INTERNAL_DOCUMENTS_PER_YEAR,
      carriedOver: 0,
    });
  });

  it("remaining never goes negative", () => {
    expect(computeAllowance(new Map([[0, 2600]]), 0).remaining).toBe(0);
  });
});
