import { describe, expect, it } from "vitest";
import { generateReferralCode } from "../../server/services/referral-code";

describe("T-029 referral code generation", () => {
  it("has the REF-XXXX-XXXX-XXXX shape from an unambiguous alphabet", () => {
    for (let i = 0; i < 200; i += 1) {
      expect(generateReferralCode()).toMatch(
        /^REF-[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/
      );
    }
  });

  it("does not repeat across many draws", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 5000; i += 1) seen.add(generateReferralCode());
    expect(seen.size).toBe(5000);
  });
});
