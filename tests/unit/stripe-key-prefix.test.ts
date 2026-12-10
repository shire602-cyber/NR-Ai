import { describe, expect, it } from "vitest";
import { isLiveStripeKey, isStripeKey } from "../../shared/capabilities";

describe("Stripe key prefix helpers", () => {
  it("treats sk_live_ and rk_live_ as live", () => {
    expect(isLiveStripeKey("sk_live_TEST")).toBe(true);
    expect(isLiveStripeKey("rk_live_TEST")).toBe(true);
  });

  it("does not treat test keys as live", () => {
    expect(isLiveStripeKey("sk_test_TEST")).toBe(false);
    expect(isLiveStripeKey("rk_test_TEST")).toBe(false);
  });

  it("recognises all four key prefixes", () => {
    for (const k of ["sk_live_TEST", "rk_live_TEST", "sk_test_TEST", "rk_test_TEST"]) {
      expect(isStripeKey(k)).toBe(true);
    }
  });

  it("rejects empty, missing and garbage values", () => {
    for (const k of [
      "",
      undefined,
      null,
      "garbage",
      "pk_live_TEST",
      " sk_live_TEST",
      "xrk_live_",
    ]) {
      expect(isLiveStripeKey(k)).toBe(false);
      expect(isStripeKey(k)).toBe(false);
    }
  });
});
